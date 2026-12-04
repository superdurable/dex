// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Sustainable Use License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Sustainable-Use-1.0

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { DexAPIError, readResponseJSON } from '@/lib/http';
import type { FlowDefinitionTypeList, FlowTypeDefinitions, V2Catalog } from '@/lib/types';
import { webURL } from '@/lib/basePath';
import { fetchServerProtocolVersion } from '@/lib/serverInfo';
import { forgetV2CatalogRead, readV2Catalog } from './definitionListReads';
import { FlowTypeListReader } from './flowTypeListReader';
import { fetchFlowTypeDefinitions } from './flowTypeDefinitionCache';

/** One Flow type's definitions as a page reads them. */
export interface FlowTypeDefinitionsState {
  status: 'loading' | 'ready' | 'missing' | 'failed';
  value: FlowTypeDefinitions | null;
  error: string;
}

interface WebCatalogValue {
  /** True once the Flow type list answered or failed. */
  ready: boolean;
  /** True when a Dex server answers, whether or not Flow definitions are loaded. */
  canUseOperatorAPI: boolean;
  /** True where Dex Web runs local Connector setup; read once per app load. */
  hasConnectorSetup: boolean;
  /** The server's current protocol version; 0 until known or when unreported. */
  serverProtocolVersion: number;
  /** Reads the server's protocol version again, such as right before a dialog that depends on it opens. */
  refreshServerProtocolVersion: () => Promise<ServerProtocolRead>;
  canUseV2: boolean;
  /** Every Flow type with a definition; reading it reads no definition. A failed read keeps the last list. */
  flowTypes: FlowDefinitionTypeList | null;
  /** Requests a refresh of the Flow type list. */
  refreshFlowTypes: () => void;
  /** Every v2 contract, loaded only after a page calls useV2Catalog. */
  catalog: V2Catalog | null;
  catalogError: string;
  requestCatalog: () => void;
  /** The Flow types a page asked for with useFlowTypeDefinitions. */
  flowTypeDefinitions: Readonly<Record<string, FlowTypeDefinitionsState>>;
  requestFlowTypeDefinitions: (flowType: string) => void;
  /** The X-Dex-Flow-Definition-Revision value for a request about these Flow types. */
  revisionFor: (flowTypes: readonly string[]) => string;
  /** Why the Flow type list failed; set only while no read of it has succeeded. */
  error: string;
  definitionUpdateKey: number;
  handleDefinitionError: (error: unknown) => boolean;
}

/** One read of the server protocol; a caller acts on it only while isLatest() is true. */
export interface ServerProtocolRead {
  version: number;
  /** False once a newer read started, so an older answer cannot open a dialog. */
  isLatest: () => boolean;
}

const WebCatalogContext = createContext<WebCatalogValue | null>(null);

/**
 * Loads Flow definitions only when a page needs them.
 *
 * The app reads the Flow type list on load. A refreshFlowTypes call reads it again; calls made while a read is
 * in flight merge into one read after it. A run page reads its own Flow type, and only pages that list every
 * v2 contract, such as Work Queue, read the whole catalog.
 */
export function WebCatalogProvider({ children }: { children: ReactNode }) {
  const [flowTypes, setFlowTypes] = useState<FlowDefinitionTypeList | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [catalog, setCatalog] = useState<V2Catalog | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [flowTypeDefinitions, setFlowTypeDefinitions] = useState<Record<string, FlowTypeDefinitionsState>>({});
  const [definitionUpdateKey, setDefinitionUpdateKey] = useState(0);
  const [notice, setNotice] = useState('');
  const [hasConnectorSetup, setHasConnectorSetup] = useState(false);
  const [serverProtocolVersion, setServerProtocolVersion] = useState(0);
  const isCatalogRequested = useRef(false);
  const requestedFlowTypes = useRef(new Set<string>());
  // Each load takes a number; only the newest load of a kind may apply, so a slow older answer never wins.
  const latestLoads = useRef(new Map<string, number>());
  const loadCount = useRef(0);
  const startLoad = useCallback((kind: string) => {
    loadCount.current += 1;
    latestLoads.current.set(kind, loadCount.current);
    const load = loadCount.current;
    return () => latestLoads.current.get(kind) === load;
  }, []);

  const flowTypeListReader = useRef<FlowTypeListReader | null>(null);
  const refreshFlowTypes = useCallback(() => flowTypeListReader.current?.requestRead(), []);

  const loadCatalog = useCallback(async (fresh = false) => {
    const isLatest = startLoad('catalog');
    try {
      const value = await readV2Catalog({ fresh });
      if (!isLatest()) return;
      setCatalog(value);
      setCatalogError('');
    } catch (loadError) {
      if (!isLatest()) return;
      setCatalogError(loadError instanceof Error ? loadError.message : 'Dex Web catalog failed to load');
    }
  }, [startLoad]);

  const loadFlowTypeDefinitions = useCallback(async (flowType: string) => {
    const isLatest = startLoad(`flow-type:${flowType}`);
    try {
      const value = await fetchFlowTypeDefinitions(flowType);
      if (!isLatest()) return;
      setFlowTypeDefinitions((current) => ({
        ...current,
        [flowType]: { status: value ? 'ready' : 'missing', value, error: '' },
      }));
    } catch (loadError) {
      if (!isLatest()) return;
      const message = loadError instanceof Error ? loadError.message : 'Flow definition failed to load';
      setFlowTypeDefinitions((current) => ({
        ...current,
        [flowType]: { status: 'failed', value: current[flowType]?.value ?? null, error: message },
      }));
    }
  }, [startLoad]);

  useEffect(() => {
    let hasLoadedList = false;
    const reader = new FlowTypeListReader((result) => {
      if ('list' in result) {
        hasLoadedList = true;
        setFlowTypes(result.list);
        setError('');
      } else if (!hasLoadedList) {
        setError(result.error instanceof Error ? result.error.message : 'Dex Web catalog failed to load');
      }
      // A failed refresh keeps the last list and shows no error, so pages keep their content.
      setReady(true);
    });
    flowTypeListReader.current = reader;
    reader.requestRead();
    return () => {
      reader.stop();
      if (flowTypeListReader.current === reader) flowTypeListReader.current = null;
    };
  }, []);

  // The listing exists only where Dex Web runs local Connector setup, which does not change while it runs, and
  // the listing reads every definition, so the app asks once instead of on every page.
  const isOperatorAPI = flowTypes?.operatorAPI === true;
  useEffect(() => {
    if (!isOperatorAPI) return undefined;
    const controller = new AbortController();
    fetch(webURL('/api/v2/connector-connections'), { signal: controller.signal })
      .then((response) => readResponseJSON<{ enabled: boolean }>(response))
      .then((listing) => setHasConnectorSetup(isConnectorSetupApplicable(listing)))
      // Without local Connector setup the route does not exist, so the link stays hidden.
      .catch(() => {
        if (!controller.signal.aborted) setHasConnectorSetup(false);
      });
    return () => controller.abort();
  }, [isOperatorAPI]);

  /** Reads the protocol version; only the newest read sets it, and an aborted read does not. */
  const loadServerProtocolVersion = useCallback(async (signal?: AbortSignal): Promise<ServerProtocolRead> => {
    const isLatest = startLoad('server-info');
    const version = await fetchServerProtocolVersion(signal);
    if (isLatest() && !signal?.aborted) setServerProtocolVersion(version);
    return { version, isLatest };
  }, [startLoad]);

  useEffect(() => {
    if (!isOperatorAPI) return undefined;
    const controller = new AbortController();
    void loadServerProtocolVersion(controller.signal);
    return () => controller.abort();
  }, [isOperatorAPI, loadServerProtocolVersion]);

  const refreshServerProtocolVersion = useCallback(() => loadServerProtocolVersion(), [loadServerProtocolVersion]);

  const requestCatalog = useCallback(() => {
    if (isCatalogRequested.current) return;
    isCatalogRequested.current = true;
    void loadCatalog();
  }, [loadCatalog]);

  const requestFlowTypeDefinitions = useCallback((flowType: string) => {
    if (flowType === '' || requestedFlowTypes.current.has(flowType)) return;
    requestedFlowTypes.current.add(flowType);
    setFlowTypeDefinitions((current) => ({ ...current, [flowType]: { status: 'loading', value: null, error: '' } }));
    void loadFlowTypeDefinitions(flowType);
  }, [loadFlowTypeDefinitions]);

  const revisionFor = useCallback((requested: readonly string[]) => {
    const revisions = new Set<string>();
    for (const flowType of requested) {
      const revision = flowTypeDefinitions[flowType]?.value?.v2?.definitionRevision
        ?? catalog?.flows.find((entry) => entry.flowType === flowType)?.definitionRevision
        ?? '';
      if (revision !== '') revisions.add(revision);
    }
    return [...revisions].join(',');
  }, [catalog, flowTypeDefinitions]);

  const handleDefinitionError = useCallback((failedRequest: unknown) => {
    if (!(failedRequest instanceof DexAPIError) || failedRequest.code !== 'FLOW_DEFINITION_CHANGED') {
      return false;
    }
    setNotice('Flow Definition updated. Review the refreshed definition and confirm the operation again.');
    setDefinitionUpdateKey((current) => current + 1);
    // A read that started before the change may answer with the old definition, so these never join one.
    refreshFlowTypes();
    if (isCatalogRequested.current) void loadCatalog(true);
    // A read another page started, such as the search fields, must not answer this provider's first request.
    else forgetV2CatalogRead();
    for (const flowType of requestedFlowTypes.current) void loadFlowTypeDefinitions(flowType);
    return true;
  }, [loadCatalog, loadFlowTypeDefinitions, refreshFlowTypes]);

  const value = useMemo<WebCatalogValue>(() => ({
    ready,
    canUseOperatorAPI: flowTypes?.operatorAPI === true,
    hasConnectorSetup,
    serverProtocolVersion,
    refreshServerProtocolVersion,
    canUseV2: flowTypes?.operatorAPI === true && flowTypes.configured,
    flowTypes,
    refreshFlowTypes,
    catalog,
    catalogError,
    requestCatalog,
    flowTypeDefinitions,
    requestFlowTypeDefinitions,
    revisionFor,
    error,
    definitionUpdateKey,
    handleDefinitionError,
  }), [
    catalog,
    catalogError,
    definitionUpdateKey,
    error,
    flowTypeDefinitions,
    flowTypes,
    handleDefinitionError,
    hasConnectorSetup,
    ready,
    refreshFlowTypes,
    requestCatalog,
    requestFlowTypeDefinitions,
    refreshServerProtocolVersion,
    revisionFor,
    serverProtocolVersion,
  ]);

  return (
    <WebCatalogContext.Provider value={value}>
      {notice && <div className="error-banner" role="status">{notice}</div>}
      {children}
    </WebCatalogContext.Provider>
  );
}

/** Connector setup applies wherever local Connector setup runs, even before any connection exists. */
export function isConnectorSetupApplicable(listing: { enabled: boolean } | null): boolean {
  return listing?.enabled === true;
}

/** The catalog, or null outside a WebCatalogProvider, such as a page rendered on its own in a test. */
export function useOptionalWebCatalog() {
  return useContext(WebCatalogContext);
}

export function useWebCatalog() {
  const value = useContext(WebCatalogContext);
  if (!value) throw new Error('useWebCatalog must be used inside WebCatalogProvider');
  return value;
}

/** The catalog with every v2 contract loaded; for pages that list every Flow type. */
export function useV2Catalog() {
  const value = useWebCatalog();
  const { requestCatalog } = value;
  useEffect(() => { requestCatalog(); }, [requestCatalog]);
  return value;
}

/** One Flow type's definitions, loaded on first use; null without a Flow type or a provider. */
export function useFlowTypeDefinitions(flowType: string | undefined): FlowTypeDefinitionsState | null {
  const value = useOptionalWebCatalog();
  const requestFlowTypeDefinitions = value?.requestFlowTypeDefinitions;
  useEffect(() => {
    if (flowType) requestFlowTypeDefinitions?.(flowType);
  }, [flowType, requestFlowTypeDefinitions]);
  if (!flowType || !value) return null;
  return value.flowTypeDefinitions[flowType] ?? { status: 'loading', value: null, error: '' };
}

/** The definitions of several Flow types, loaded on first use, for controls that read their graphs. */
export function useFlowTypesDefinitions(flowTypes: readonly string[]): FlowTypeDefinitions[] {
  const { flowTypeDefinitions, requestFlowTypeDefinitions } = useWebCatalog();
  const flowTypesKey = flowTypes.join('\n');
  useEffect(() => {
    for (const flowType of flowTypesKey.split('\n')) requestFlowTypeDefinitions(flowType);
  }, [flowTypesKey, requestFlowTypeDefinitions]);
  return flowTypes
    .map((flowType) => flowTypeDefinitions[flowType]?.value)
    .filter((value): value is FlowTypeDefinitions => value !== null && value !== undefined);
}
