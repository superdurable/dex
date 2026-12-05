// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web

import (
	"io/fs"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/superdurable/dex/sdk-go/gen/dexpb"
	"github.com/superdurable/dex/web/api"
	"github.com/superdurable/dex/web/internal/gzipresponse"
)

// EmbeddedSiteConfig configures Dex Web pages that a host HTTP server serves for many Dex Servers.
// It is read once by NewEmbeddedSite.
type EmbeddedSiteConfig struct {
	// FrameAncestors defaults empty, which forbids framing. It has the same meaning as Config.FrameAncestors.
	FrameAncestors []string
	// AllowedHosts defaults empty, which accepts every Host because the host server owns Host checks. When it has
	// an entry, /api requests must name a loopback name, an IP address, or one of these hosts; an entry may carry
	// a port, which is ignored. Other Hosts get HTTP 403.
	AllowedHosts []string
	// WebVersion defaults empty and has the same meaning as Config.WebVersion for every target.
	WebVersion string
	// HistoryWaitTimeout limits GET /api/flows/wait for every target. Zero uses DefaultHistoryWaitTimeout.
	HistoryWaitTimeout time.Duration
}

// EmbeddedSiteTarget is the Dex Server that one request reaches. Dex Web keeps no part of it after the request.
// The only exception is the directory path in the once-per-directory warning record.
type EmbeddedSiteTarget struct {
	// FlowServiceClient is required and already carries the credentials for the Dex Server.
	FlowServiceClient dexpb.FlowServiceClient
	// BasePath is the URL path prefix of this Dex Web, such as "/dex-web/server-a"; ValidateBasePath lists its form.
	BasePath string
	// FlowRenderingDirectory defaults empty, meaning no Flow Definition Graph files; otherwise Dex Web reads the
	// JSON files under it on every definition request.
	//
	// Dex Web also reads the definitions that Workers uploaded to the Dex Server through FlowServiceClient,
	// so a target needs no directory for them. A Flow type that a file in this directory declares comes only
	// from the directory. Changed in 1.45.0: Dex Web reads uploaded definitions.
	FlowRenderingDirectory string
	// HasHostNavigation defaults false, meaning Dex Web draws its own rail. True means the host draws the
	// navigation around Dex Web, so Dex Web draws no rail.
	HasHostNavigation bool
}

// EmbeddedSite serves Dex Web for a target chosen per request. It shares only immutable pages between targets.
// The only exception is the once-per-directory warning record.
type EmbeddedSite struct {
	pages                       *sitePages
	protection                  apiRequestProtection
	webVersion                  string
	historyWaitTimeout          time.Duration
	checkedRenderingDirectories sync.Map
}

// NewEmbeddedSite builds the shared pages from assets, whose "dist" directory holds the built SPA.
// It returns an error when cfg.FrameAncestors or cfg.HistoryWaitTimeout is invalid.
func NewEmbeddedSite(cfg *EmbeddedSiteConfig, assets fs.FS) (*EmbeddedSite, error) {
	if cfg == nil {
		panic("embedded Web config must not be nil")
	}
	if cfg.HistoryWaitTimeout != 0 {
		if err := ValidateHistoryWaitTimeout(cfg.HistoryWaitTimeout); err != nil {
			return nil, err
		}
	}
	pages, err := newSitePages(assets, cfg.FrameAncestors)
	if err != nil {
		return nil, err
	}
	return &EmbeddedSite{
		pages:              pages,
		protection:         newAPIRequestProtection(newAllowedHostsPolicy(cfg.AllowedHosts)),
		webVersion:         cfg.WebVersion,
		historyWaitTimeout: cfg.HistoryWaitTimeout,
	}, nil
}

// SetFramingHeaders sets the Content-Security-Policy frame-ancestors and X-Frame-Options headers that
// FrameAncestors chooses, and removes an X-Frame-Options that the list does not allow. Call it before writing a
// Dex Web response that ServeTarget does not write, such as the default resolver error. Never call it for a
// page that the host writes, because it replaces the host's Content-Security-Policy.
func (site *EmbeddedSite) SetFramingHeaders(header http.Header) {
	site.pages.framePolicy.apply(header)
}

// ServeTarget serves one request against target. Routes, caches, and readiness state live only for this request.
// The probes /healthz and /readyz are served under target.BasePath and report only this target. Every response
// carries the framing headers.
//
// Changed in 1.45.22: Eligible responses are gzipped when the client accepts gzip. Negotiated
// responses include Vary: Accept-Encoding, and compressed responses use weak ETags when present.
// The embedded handler also compresses eligible WriteResolveError output. Hosts should avoid adding
// gzip middleware in front of ServeTarget.
func (site *EmbeddedSite) ServeTarget(response http.ResponseWriter, request *http.Request, target EmbeddedSiteTarget) {
	gzipresponse.Serve(response, request, http.HandlerFunc((&embeddedTargetRequest{site: site, target: target}).serve))
}

type embeddedTargetRequest struct {
	site   *EmbeddedSite
	target EmbeddedSiteTarget
}

func (targetRequest *embeddedTargetRequest) serve(response http.ResponseWriter, request *http.Request) {
	site, target := targetRequest.site, targetRequest.target
	site.SetFramingHeaders(response.Header())
	if target.FlowServiceClient == nil {
		slog.Error("Dex Web target has no FlowService client")
		api.WriteCodedError(response, http.StatusInternalServerError, "TARGET_INVALID", "Dex Web target is invalid")
		return
	}
	basePath, err := ValidateBasePath(target.BasePath)
	if err != nil {
		slog.Error("Dex Web target has an invalid base path", "error", err)
		api.WriteCodedError(response, http.StatusInternalServerError, "TARGET_INVALID", "Dex Web target is invalid")
		return
	}
	flowDefinitions, err := newFlowDefinitionSources(target.FlowRenderingDirectory, target.FlowServiceClient)
	if err != nil {
		slog.Error("Dex Web target has an invalid Flow rendering directory", "error", err)
		api.WriteCodedError(response, http.StatusInternalServerError, "TARGET_INVALID", "Dex Web target is invalid")
		return
	}
	routes := site.pages.newTargetRouteMux(targetRoutes{
		client: target.FlowServiceClient, flowDefinitions: flowDefinitions, basePath: basePath, hasHostNavigation: target.HasHostNavigation,
		webVersion: site.webVersion, historyWaitTimeout: site.historyWaitTimeout,
	})
	targetHandler := &embeddedRenderingDirectoryWarning{
		site: site, directory: flowDefinitions.directory, next: refuseWorkerHealthProbes(routes),
	}
	serveUnderBasePath(response, request, basePath, site.protection.wrap(targetHandler))
}

type embeddedRenderingDirectoryWarning struct {
	site      *EmbeddedSite
	directory string
	next      http.Handler
}

func (warning *embeddedRenderingDirectoryWarning) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	// Embedded targets first become known when the host resolves a request.
	if warning.directory != "" && request.URL.Path != "/readyz" && request.URL.Path != "/healthz" {
		if _, checked := warning.site.checkedRenderingDirectories.LoadOrStore(warning.directory, struct{}{}); !checked {
			warnUnavailableFlowRenderingDirectory(warning.directory)
		}
	}
	warning.next.ServeHTTP(response, request)
}

// refuseWorkerHealthProbes keeps callers from making the host process dial addresses inside its network.
func refuseWorkerHealthProbes(next http.Handler) http.Handler {
	return http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/api/v2/worker-health" {
			api.WriteCodedError(response, http.StatusNotFound, "WORKER_HEALTH_UNAVAILABLE", "Worker health probes are not available in embedded Dex Web")
			return
		}
		next.ServeHTTP(response, request)
	})
}

// IsMutatingAPIRequest reports whether a request may change Flows or Connector configuration.
//
// apiPath is the request path relative to the Dex Web base path, such as "/api/flows/stop". Every method other
// than GET, HEAD, and OPTIONS mutates, except these read-only searches and loads:
// POST /api/flows/search, POST /api/v2/search, and POST /api/blobs/load.
// An unknown path with an unsafe method counts as mutating.
//
// It returns true when the request needs write permission.
func IsMutatingAPIRequest(method string, apiPath string) bool {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	case http.MethodPost:
		switch apiPath {
		case "/api/flows/search", "/api/v2/search", "/api/blobs/load":
			return false
		}
	}
	return true
}
