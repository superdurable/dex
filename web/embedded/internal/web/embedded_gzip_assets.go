// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

package web

import (
	"bytes"
	"embed"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"sync"

	"github.com/superdurable/dex/web/embedded/internal/web/internal/gzipresponse"
)

var gzipAssetsByFilesystem sync.Map

type embeddedGzipAssets struct {
	root  fs.FS
	files sync.Map
}

type gzipAssetSource struct {
	root fs.FS
	name string
}

func gzipAssetsFor(assets embed.FS, root fs.FS) *embeddedGzipAssets {
	cache, _ := gzipAssetsByFilesystem.LoadOrStore(assets, &embeddedGzipAssets{root: root})
	return cache.(*embeddedGzipAssets)
}

func (assets *embeddedGzipAssets) serve(response http.ResponseWriter, request *http.Request, name string, file fs.File) bool {
	if strings.HasSuffix(request.URL.Path, "/") || strings.HasSuffix(request.URL.Path, "/index.html") {
		return false
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	content, ok := file.(io.ReadSeeker)
	if !ok {
		return false
	}
	header := response.Header()
	if _, declared := header["Content-Type"]; !declared {
		contentType, err := embeddedAssetContentType(name, content)
		if err != nil {
			return false
		}
		header.Set("Content-Type", contentType)
	}
	gzipresponse.AddVary(header)
	if gzipresponse.IsCompressible(header.Get("Content-Type")) && info.Size() >= gzipresponse.MinimumCompressedBodyBytes &&
		gzipresponse.AcceptsGzip(request) && header.Get("Content-Encoding") == "" {
		if encoded := assets.compressedBytes(name); encoded != nil {
			gzipresponse.SetGzipHeaders(header)
			content = bytes.NewReader(encoded)
		}
	}
	http.ServeContent(response, request, name, info.ModTime(), content)
	return true
}

func (assets *embeddedGzipAssets) compressedBytes(name string) []byte {
	load, found := assets.files.Load(name)
	if !found {
		source := gzipAssetSource{root: assets.root, name: name}
		load, _ = assets.files.LoadOrStore(name, sync.OnceValue(source.compress))
	}
	return load.(func() []byte)()
}

func embeddedAssetContentType(name string, content io.ReadSeeker) (string, error) {
	contentType := mime.TypeByExtension(path.Ext(name))
	if contentType != "" {
		return contentType, nil
	}
	var prefix [512]byte
	length, _ := io.ReadFull(content, prefix[:])
	_, err := content.Seek(0, io.SeekStart)
	return http.DetectContentType(prefix[:length]), err
}

func (source gzipAssetSource) compress() []byte {
	file, err := source.root.Open(source.name)
	if err != nil {
		return nil
	}
	defer file.Close()
	var encoded bytes.Buffer
	if err := gzipresponse.CompressAsset(&encoded, file); err != nil {
		return nil
	}
	return encoded.Bytes()
}
