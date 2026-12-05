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
import type { FlowDefinitionTypeList, FlowTypeDefinitions, V2CatalogEntry } from '@/lib/types';
import { webURL } from '@/lib/basePath';
import { isConnectorSetupDeclared, readHasConnectorSetup } from '@/lib/connectorSetup';
import { fetchServerProtocolVersion } from '@/lib/serverInfo';
import { fetchFlowDefinitionTypeList, fetchFlowTypeDefinitions } from './flowTypeDefinitionCache';

/** One Flow type's definitions as a page reads them. */
export interface FlowTypeDefinitionsState {
  status: 'loading' | 'ready' | 'missing' | 'failed';
  value: FlowTypeDefinitions | null;
  error: string;
}

/** One Flow type whose definitions failed to load. */
export interface FlowTypeDefinitionsFailure {
  flowType: string;
  error: string;
}

/** The v2 contract of every listed Flow type, for pages that list every Flow type. */
export interface FlowTypeV2Contracts {
  /** True once every listed Flow type answered or failed. */
  isSettled: boolean;
  /** The Flow types with a valid v2 contract, sorted by Flow type. */
  flows: V2CatalogEntry[];
  failures: FlowTypeDefinitionsFailure[];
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
  /** Every Flow type with a definition and its storage revision; reading it reads no definition. */
  flowTypes: FlowDefinitionTypeList | null;
  /** The Flow types a page asked for with useFlowTypeDefinitions. */
  flowTypeDefinitions: Readonly<Record<string, FlowTypeDefinitionsState>>;
  requestFlowTypeDefinitions: (flowType: string) => void;
  /** The X-Dex-Flow-Definition-Revision value for a request about these Flow types. */
  revisionFor: (flowTypes: readonly string[]) => string;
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
 * The app reads the Flow type list once. A run page reads its own Flow type, and only pages that list
 * every v2 contract, such as Work Queue, read every Flow type, one request per Flow type.
 */
export function WebCatalogProvider({ children }: { children: ReactNode }) {
  const [flowTypes, setFlowTypes] = useState<FlowDefinitionTypeList | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [flowTypeDefinitions, setFlowTypeDefinitions] = useState<Record<string, FlowTypeDefinitionsState>>({});
  const [definitionUpdateKey, setDefinitionUpdateKey] = useState(0);
  const [notice, setNotice] = useState('');
  const [hasConnectorSetup, setHasConnectorSetup] = useState(false);
  const [serverProtocolVersion, setServerProtocolVersion] = useState(0);
  const requestedFlowTypes = useRef(new Set<string>());
  // Per-type reads wait for the list, so each read can name the storage revision the list reported.
  const listedFlowTypes = useRef<FlowDefinitionTypeList | null>(null);
  const isListSettled = useRef(false);
  // Each load takes a number; only the newest load of a kind may apply, so a slow older answer never wins.
  const latestLoads = useRef(new Map<string, number>());
  const loadCount = useRef(0);
  const startLoad = useCallback((kind: string) => {
    loadCount.current += 1;
    latestLoads.current.set(kind, loadCount.current);
    const load = loadCount.current;
    return () => latestLoads.current.get(kind) === load;
  }, []);

  /** Reads the Flow type list; only the newest read sets the list or the error, and an aborted read sets neither. */
  const loadFlowTypes = useCallback(async (signal?: AbortSignal) => {
    const isLatest = startLoad('flow-types');
    try {
      const value = await fetchFlowDefinitionTypeList(signal);
      if (!isLatest() || signal?.aborted) return;
      listedFlowTypes.current = value;
      setFlowTypes(value);
      setError('');
    } catch (loadError) {
      if (!isLatest() || signal?.aborted) return;
      setError(loadError instanceof Error ? loadError.message : 'Dex Web catalog failed to load');
    }
  }, [startLoad]);

  const loadFlowTypeDefinitions = useCallback(async (flowType: string) => {
    const isLatest = startLoad(`flow-type:${flowType}`);
    const revision = listedFlowTypes.current?.flowTypes.find((entry) => entry.flowType === flowType)?.revision ?? '';
    try {
      const value = await fetchFlowTypeDefinitions(flowType, { revision });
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
    const controller = new AbortController();
    void loadFlowTypes(controller.signal).finally(() => {
      if (controller.signal.aborted) return;
      isListSettled.current = true;
      setReady(true);
      for (const flowType of requestedFlowTypes.current) void loadFlowTypeDefinitions(flowType);
    });
    return () => controller.abort();
  }, [loadFlowTypeDefinitions, loadFlowTypes]);

  // The listing exists only where Dex Web runs local Connector setup, which does not change while it runs, and
  // the listing reads every definition, so the app asks once instead of on every page.
  const isOperatorAPI = flowTypes?.operatorAPI === true;
  useEffect(() => {
    if (!isOperatorAPI) return undefined;
    // A page Dex Web served says so in a meta tag; only the Vite dev server still asks the listing.
    if (isConnectorSetupDeclared()) {
      setHasConnectorSetup(readHasConnectorSetup());
      return undefined;
    }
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

  const requestFlowTypeDefinitions = useCallback((flowType: string) => {
    if (flowType === '' || requestedFlowTypes.current.has(flowType)) return;
    requestedFlowTypes.current.add(flowType);
    setFlowTypeDefinitions((current) => ({ ...current, [flowType]: { status: 'loading', value: null, error: '' } }));
    if (isListSettled.current) void loadFlowTypeDefinitions(flowType);
  }, [loadFlowTypeDefinitions]);

  const revisionFor = useCallback((requested: readonly string[]) => {
    const revisions = new Set<string>();
    for (const flowType of requested) {
      const revision = flowTypeDefinitions[flowType]?.value?.v2?.definitionRevision ?? '';
      if (revision !== '') revisions.add(revision);
    }
    return [...revisions].join(',');
  }, [flowTypeDefinitions]);

  const handleDefinitionError = useCallback((failedRequest: unknown) => {
    if (!(failedRequest instanceof DexAPIError) || failedRequest.code !== 'FLOW_DEFINITION_CHANGED') {
      return false;
    }
    setNotice('Flow Definition updated. Review the refreshed definition and confirm the operation again.');
    setDefinitionUpdateKey((current) => current + 1);
    // The new list names each changed Flow type's new revision, so only changed types are read again.
    void loadFlowTypes().then(() => {
      for (const flowType of requestedFlowTypes.current) void loadFlowTypeDefinitions(flowType);
    });
    return true;
  }, [loadFlowTypeDefinitions, loadFlowTypes]);

  const value = useMemo<WebCatalogValue>(() => ({
    ready,
    canUseOperatorAPI: flowTypes?.operatorAPI === true,
    hasConnectorSetup,
    serverProtocolVersion,
    refreshServerProtocolVersion,
    canUseV2: flowTypes?.operatorAPI === true && flowTypes.configured,
    flowTypes,
    flowTypeDefinitions,
    requestFlowTypeDefinitions,
    revisionFor,
    error,
    definitionUpdateKey,
    handleDefinitionError,
  }), [
    definitionUpdateKey,
    error,
    flowTypeDefinitions,
    flowTypes,
    handleDefinitionError,
    hasConnectorSetup,
    ready,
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

/** The catalog with the v2 contract of every listed Flow type; for pages that list every Flow type. */
export function useFlowTypeV2Contracts() {
  const value = useWebCatalog();
  const { flowTypes, flowTypeDefinitions, ready, error, requestFlowTypeDefinitions } = value;
  const listedFlowTypesKey = (flowTypes?.flowTypes ?? []).map((entry) => entry.flowType).join('\n');
  useEffect(() => {
    if (listedFlowTypesKey === '') return;
    for (const flowType of listedFlowTypesKey.split('\n')) requestFlowTypeDefinitions(flowType);
  }, [listedFlowTypesKey, requestFlowTypeDefinitions]);
  const contracts = useMemo(
    () => flowTypeV2Contracts(ready && error === '' ? flowTypes : null, ready, flowTypeDefinitions),
    [error, flowTypeDefinitions, flowTypes, ready],
  );
  return { ...value, contracts };
}

/** Collects the listed Flow types' v2 contracts; it is settled once each type answered or failed. */
export function flowTypeV2Contracts(
  flowTypes: FlowDefinitionTypeList | null,
  isListSettled: boolean,
  flowTypeDefinitions: Readonly<Record<string, FlowTypeDefinitionsState>>,
): FlowTypeV2Contracts {
  const flows: V2CatalogEntry[] = [];
  const failures: FlowTypeDefinitionsFailure[] = [];
  let isSettled = isListSettled;
  for (const { flowType } of flowTypes?.flowTypes ?? []) {
    const state = flowTypeDefinitions[flowType];
    if (!state || state.status === 'loading') {
      isSettled = false;
    } else if (state.status === 'failed') {
      failures.push({ flowType, error: state.error });
    } else if (state.value?.v2) {
      flows.push(state.value.v2);
    }
  }
  flows.sort((left, right) => (left.flowType < right.flowType ? -1 : left.flowType > right.flowType ? 1 : 0));
  return { isSettled, flows, failures };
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
