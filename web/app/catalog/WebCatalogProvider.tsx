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

/** The definitions of every listed Flow type, for pages that show every Flow type. */
export interface ListedFlowTypeDefinitions {
  /** True once the list and every listed Flow type answered or failed. */
  isSettled: boolean;
  /** The answers of the listed Flow types that have a definition, in list order. */
  values: FlowTypeDefinitions[];
  failures: FlowTypeDefinitionsFailure[];
  /** The definition sources the list could not read, such as an unreachable Dex Server. */
  sourceErrors: string[];
}

/** The v2 contract of every listed Flow type, for pages that list every Flow type. */
export interface FlowTypeV2Contracts {
  /** True once every listed Flow type answered or failed. */
  isSettled: boolean;
  /** The Flow types with a valid v2 contract, sorted by Flow type. */
  flows: V2CatalogEntry[];
  failures: FlowTypeDefinitionsFailure[];
  /** The definition sources the list could not read, such as an unreachable Dex Server. */
  sourceErrors: string[];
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
  /** Reads the list again, then the Flow types whose revision changed; concurrent calls share one read. */
  refreshFlowTypes: () => Promise<void>;
  /** The Flow types that pages currently show. */
  flowTypeDefinitions: Readonly<Record<string, FlowTypeDefinitionsState>>;
  /** Keeps these Flow types loaded until the returned function runs; the last leaver stops its read. */
  subscribeFlowTypeDefinitions: (flowTypes: readonly string[]) => () => void;
  /** The X-Dex-Flow-Definition-Revision value for a request about these Flow types. */
  revisionFor: (flowTypes: readonly string[]) => string;
  error: string;
  definitionUpdateKey: number;
  /** True from a FLOW_DEFINITION_CHANGED answer until the refreshed definitions are in place. */
  isDefinitionRefreshPending: boolean;
  handleDefinitionError: (error: unknown) => boolean;
}

/** One read of the server protocol; a caller acts on it only while isLatest() is true. */
export interface ServerProtocolRead {
  version: number;
  /** False once a newer read started, so an older answer cannot open a dialog. */
  isLatest: () => boolean;
}

/** What the Provider last committed for one Flow type, so a list refresh can tell whether to read it again. */
interface CommittedFlowType {
  /** The storage revision the list named when the read started; empty when unknown. */
  listedRevision: string;
  listGeneration: number;
  status: FlowTypeDefinitionsState['status'];
}

/** One Flow type read in flight. */
interface FlowTypeLoad {
  listedRevision: string;
  /** The revision query parameter; empty for a conditional read of the current definition. */
  requestedRevision: string;
  listGeneration: number;
  controller: AbortController;
  promise: Promise<void>;
}

const WebCatalogContext = createContext<WebCatalogValue | null>(null);

/**
 * Loads Flow definitions only when a page needs them.
 *
 * The app reads the Flow type list once. A run page reads its own Flow type, and only pages that list
 * every v2 contract, such as Work Queue, read every Flow type, one request per Flow type.
 * The list is read again on each navigation, and only Flow types whose revision changed are read again.
 */
export function WebCatalogProvider({ children }: { children: ReactNode }) {
  const [flowTypes, setFlowTypes] = useState<FlowDefinitionTypeList | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [flowTypeDefinitions, setFlowTypeDefinitions] = useState<Record<string, FlowTypeDefinitionsState>>({});
  const [definitionUpdateKey, setDefinitionUpdateKey] = useState(0);
  const [isDefinitionRefreshPending, setIsDefinitionRefreshPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [hasConnectorSetup, setHasConnectorSetup] = useState(false);
  const [serverProtocolVersion, setServerProtocolVersion] = useState(0);
  const isMounted = useRef(false);
  // Per-type reads wait for the list, so each read can name the storage revision the list reported.
  const listedFlowTypes = useRef<FlowDefinitionTypeList | null>(null);
  // Zero until the first list read settles; each settled read adds one.
  const listGeneration = useRef(0);
  // The list read in flight; it resolves once its list and generation are in place.
  const listRead = useRef<Promise<void> | null>(null);
  // Set by a refresh during a read, so one more read starts after it.
  const isListRereadPending = useRef(false);
  const subscriberCounts = useRef(new Map<string, number>());
  const flowTypeLoads = useRef(new Map<string, FlowTypeLoad>());
  const committedFlowTypes = useRef(new Map<string, CommittedFlowType>());
  const definitionRefresh = useRef<Promise<void> | null>(null);
  // Each load takes a number; only the newest load of a kind may apply, so a slow older answer never wins.
  const latestLoads = useRef(new Map<string, number>());
  const loadCount = useRef(0);
  const startLoad = useCallback((kind: string) => {
    loadCount.current += 1;
    latestLoads.current.set(kind, loadCount.current);
    const load = loadCount.current;
    return () => latestLoads.current.get(kind) === load;
  }, []);

  /** Reads one Flow type; a newer read of the same Flow type aborts this one, so its answer never applies. */
  const loadFlowType = useCallback((flowType: string, listedRevision: string, requestedRevision: string) => {
    const previous = flowTypeLoads.current.get(flowType);
    if (previous && previous.requestedRevision === requestedRevision
      && (requestedRevision !== '' || previous.listGeneration === listGeneration.current)) {
      return previous.promise;
    }
    previous?.controller.abort();
    const controller = new AbortController();
    const generation = listGeneration.current;
    const isCurrent = () => flowTypeLoads.current.get(flowType)?.controller === controller;
    setFlowTypeDefinitions((current) => (current[flowType]
      ? current
      : { ...current, [flowType]: { status: 'loading', value: null, error: '' } }));
    const commit = (state: FlowTypeDefinitionsState) => {
      committedFlowTypes.current.set(flowType, { listedRevision, listGeneration: generation, status: state.status });
      setFlowTypeDefinitions((current) => ({ ...current, [flowType]: state }));
    };
    const promise = (async () => {
      try {
        const value = await fetchFlowTypeDefinitions(flowType, { revision: requestedRevision, signal: controller.signal });
        if (!isCurrent()) return;
        commit({ status: value ? 'ready' : 'missing', value, error: '' });
      } catch (loadError) {
        if (!isCurrent()) return;
        if (controller.signal.aborted) {
          // Every page that showed it left; the next page to ask starts the read again.
          setFlowTypeDefinitions((current) => {
            if (current[flowType]?.status !== 'loading') return current;
            const { [flowType]: _left, ...rest } = current;
            return rest;
          });
          return;
        }
        const message = loadError instanceof Error ? loadError.message : 'Flow definition failed to load';
        setFlowTypeDefinitions((current) => {
          const state: FlowTypeDefinitionsState = { status: 'failed', value: current[flowType]?.value ?? null, error: message };
          committedFlowTypes.current.set(flowType, { listedRevision, listGeneration: generation, status: 'failed' });
          return { ...current, [flowType]: state };
        });
      } finally {
        if (isCurrent()) flowTypeLoads.current.delete(flowType);
      }
    })();
    flowTypeLoads.current.set(flowType, { listedRevision, requestedRevision, listGeneration: generation, controller, promise });
    return promise;
  }, []);

  /**
   * Reads a shown Flow type when the list names a new storage revision for it.
   * A Flow type without a storage revision is read again, conditionally, once per list read.
   * After a FLOW_DEFINITION_CHANGED answer, an unchanged revision is read again without the revision parameter.
   */
  const syncFlowType = useCallback((flowType: string, isAfterDefinitionChange: boolean): Promise<void> => {
    if (listGeneration.current === 0) return Promise.resolve();
    const generation = listGeneration.current;
    const listedRevision = listedFlowTypes.current?.flowTypes.find((entry) => entry.flowType === flowType)?.revision ?? '';
    const committed = committedFlowTypes.current.get(flowType);
    const inFlight = flowTypeLoads.current.get(flowType);
    if (isAfterDefinitionChange) {
      // The list read for this refresh already read it again, after the conflict.
      if (inFlight?.listGeneration === generation) return inFlight.promise;
      if (committed?.listGeneration === generation) return Promise.resolve();
      const isRevisionNew = listedRevision !== '' && committed?.listedRevision !== listedRevision;
      return loadFlowType(flowType, listedRevision, isRevisionNew ? listedRevision : '');
    }
    if (inFlight && inFlight.listedRevision === listedRevision
      && (listedRevision !== '' || inFlight.listGeneration === generation)) {
      return inFlight.promise;
    }
    const isCommittedCurrent = committed !== undefined && (listedRevision === ''
      ? committed.listGeneration === generation
      : committed.listedRevision === listedRevision
        && (committed.status !== 'failed' || committed.listGeneration === generation));
    if (isCommittedCurrent) return Promise.resolve();
    return loadFlowType(flowType, listedRevision, listedRevision);
  }, [loadFlowType]);

  const syncShownFlowTypes = useCallback((isAfterDefinitionChange: boolean) => Promise.all(
    [...subscriberCounts.current.keys()].map((flowType) => syncFlowType(flowType, isAfterDefinitionChange)),
  ), [syncFlowType]);

  /**
   * Reads the Flow type list once; a read that answers after the Provider unmounted sets nothing.
   * It resolves once the list and its generation are in place; the shown Flow types then sync on their own.
   */
  const startFlowTypeListRead = useCallback((): Promise<void> => {
    const read = (async () => {
      try {
        const value = await fetchFlowDefinitionTypeList();
        if (!isMounted.current) return;
        listedFlowTypes.current = value;
        setFlowTypes(value);
        setError('');
      } catch (loadError) {
        if (!isMounted.current) return;
        // A failed reread keeps the last list, so a page that shows it stays usable.
        if (listedFlowTypes.current === null) {
          setError(loadError instanceof Error ? loadError.message : 'Dex Web catalog failed to load');
        }
      }
      listGeneration.current += 1;
      setReady(true);
      void syncShownFlowTypes(false);
    })();
    listRead.current = read;
    // Registered before any caller's handler, so a pending reread starts before those callers look for it.
    void read.then(() => {
      if (listRead.current !== read) return;
      listRead.current = null;
      if (isListRereadPending.current) {
        isListRereadPending.current = false;
        startFlowTypeListRead();
      }
    });
    return read;
  }, [syncShownFlowTypes]);

  /**
   * Resolves once a list read that started at or after this call is in place.
   * Calls during a read share one reread after it, so navigations never queue more than one request.
   */
  const refreshFlowTypes = useCallback((): Promise<void> => {
    const inFlight = listRead.current;
    if (!inFlight) return startFlowTypeListRead();
    isListRereadPending.current = true;
    return inFlight.then(() => listRead.current ?? undefined);
  }, [startFlowTypeListRead]);

  useEffect(() => {
    isMounted.current = true;
    // The rail's effect may have started the first read in this commit already.
    if (!listRead.current) void startFlowTypeListRead();
    const loads = flowTypeLoads.current;
    return () => {
      isMounted.current = false;
      listRead.current = null;
      isListRereadPending.current = false;
      for (const load of loads.values()) load.controller.abort();
      loads.clear();
    };
  }, [startFlowTypeListRead]);

  const subscribeFlowTypeDefinitions = useCallback((requested: readonly string[]) => {
    const shown = [...new Set(requested)].filter((flowType) => flowType !== '');
    for (const flowType of shown) {
      subscriberCounts.current.set(flowType, (subscriberCounts.current.get(flowType) ?? 0) + 1);
    }
    // A navigation rereads the list in the same commit, so these Flow types sync once that read answers.
    queueMicrotask(() => {
      const syncSubscribed = () => {
        for (const flowType of shown) {
          if (subscriberCounts.current.has(flowType)) void syncFlowType(flowType, false);
        }
      };
      if (listRead.current) void listRead.current.then(syncSubscribed);
      else syncSubscribed();
    });
    return () => {
      for (const flowType of shown) {
        const count = (subscriberCounts.current.get(flowType) ?? 1) - 1;
        if (count > 0) {
          subscriberCounts.current.set(flowType, count);
          continue;
        }
        subscriberCounts.current.delete(flowType);
        // A page that subscribes again in the same commit keeps the read.
        queueMicrotask(() => {
          if (!subscriberCounts.current.has(flowType)) flowTypeLoads.current.get(flowType)?.controller.abort();
        });
      }
    };
  }, [syncFlowType]);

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
    // One refresh answers every conflict that arrives while it runs.
    if (definitionRefresh.current) return true;
    setIsDefinitionRefreshPending(true);
    const refresh = refreshFlowTypes()
      .then(() => syncShownFlowTypes(true))
      .then(() => undefined, () => undefined)
      .finally(() => {
        definitionRefresh.current = null;
        if (!isMounted.current) return;
        setIsDefinitionRefreshPending(false);
        setDefinitionUpdateKey((current) => current + 1);
      });
    definitionRefresh.current = refresh;
    return true;
  }, [refreshFlowTypes, syncShownFlowTypes]);

  const value = useMemo<WebCatalogValue>(() => ({
    ready,
    canUseOperatorAPI: flowTypes?.operatorAPI === true,
    hasConnectorSetup,
    serverProtocolVersion,
    refreshServerProtocolVersion,
    canUseV2: flowTypes?.operatorAPI === true && flowTypes.configured,
    flowTypes,
    refreshFlowTypes,
    flowTypeDefinitions,
    subscribeFlowTypeDefinitions,
    revisionFor,
    error,
    definitionUpdateKey,
    isDefinitionRefreshPending,
    handleDefinitionError,
  }), [
    definitionUpdateKey,
    error,
    flowTypeDefinitions,
    flowTypes,
    handleDefinitionError,
    hasConnectorSetup,
    isDefinitionRefreshPending,
    ready,
    refreshFlowTypes,
    refreshServerProtocolVersion,
    revisionFor,
    serverProtocolVersion,
    subscribeFlowTypeDefinitions,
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

/** Keeps one array while the Flow types stay equal, so an effect does not subscribe again on every render. */
function useStableFlowTypes(flowTypes: readonly string[]): readonly string[] {
  const stable = useRef(flowTypes);
  if (JSON.stringify(stable.current) !== JSON.stringify(flowTypes)) stable.current = flowTypes;
  return stable.current;
}

/** Keeps these Flow types loaded while the calling page shows them; nothing without a provider. */
function useShownFlowTypes(catalog: WebCatalogValue | null, flowTypes: readonly string[], isRequested = true) {
  const stableFlowTypes = useStableFlowTypes(flowTypes);
  const subscribe = catalog?.subscribeFlowTypeDefinitions;
  useEffect(() => {
    if (!isRequested || !subscribe || stableFlowTypes.length === 0) return undefined;
    return subscribe(stableFlowTypes);
  }, [isRequested, stableFlowTypes, subscribe]);
}

/** The definitions of every listed Flow type while isRequested holds; null without a provider. */
export function useOptionalListedFlowTypeDefinitions(isRequested = true): ListedFlowTypeDefinitions | null {
  const catalog = useOptionalWebCatalog();
  const flowTypes = catalog?.flowTypes ?? null;
  const listed = useMemo(() => (flowTypes?.flowTypes ?? []).map((entry) => entry.flowType), [flowTypes]);
  useShownFlowTypes(catalog, listed, isRequested);
  const ready = catalog?.ready ?? false;
  const error = catalog?.error ?? '';
  const flowTypeDefinitions = catalog?.flowTypeDefinitions;
  return useMemo(() => (flowTypeDefinitions
    ? listedFlowTypeDefinitions(ready && error === '' ? flowTypes : null, ready, flowTypeDefinitions)
    : null), [error, flowTypeDefinitions, flowTypes, ready]);
}

/** The catalog with the definitions of every listed Flow type; for pages that show every Flow type. */
export function useListedFlowTypeDefinitions() {
  const value = useWebCatalog();
  const listed = useOptionalListedFlowTypeDefinitions() as ListedFlowTypeDefinitions;
  return { ...value, listed };
}

/** The catalog with the v2 contract of every listed Flow type; for pages that list every Flow type. */
export function useFlowTypeV2Contracts() {
  const value = useWebCatalog();
  const listed = useOptionalListedFlowTypeDefinitions() as ListedFlowTypeDefinitions;
  const contracts = useMemo(() => v2ContractsOf(listed), [listed]);
  return { ...value, contracts };
}

/** The v2 contracts among the listed Flow types' definitions. */
export function v2ContractsOf(listed: ListedFlowTypeDefinitions): FlowTypeV2Contracts {
  const flows = listed.values
    .map((value) => value.v2)
    .filter((entry): entry is V2CatalogEntry => entry !== null && entry !== undefined)
    .sort((left, right) => (left.flowType < right.flowType ? -1 : left.flowType > right.flowType ? 1 : 0));
  return { isSettled: listed.isSettled, flows, failures: listed.failures, sourceErrors: listed.sourceErrors };
}

/** Collects the listed Flow types' definitions; it is settled once each type answered or failed. */
export function listedFlowTypeDefinitions(
  flowTypes: FlowDefinitionTypeList | null,
  isListSettled: boolean,
  flowTypeDefinitions: Readonly<Record<string, FlowTypeDefinitionsState>>,
): ListedFlowTypeDefinitions {
  const values: FlowTypeDefinitions[] = [];
  const failures: FlowTypeDefinitionsFailure[] = [];
  let isSettled = isListSettled;
  for (const { flowType } of flowTypes?.flowTypes ?? []) {
    const state = flowTypeDefinitions[flowType];
    if (!state || state.status === 'loading') {
      isSettled = false;
    } else if (state.status === 'failed') {
      failures.push({ flowType, error: state.error });
    } else if (state.value) {
      values.push(state.value);
    }
  }
  return { isSettled, values, failures, sourceErrors: flowTypes?.sourceErrors ?? [] };
}

/** One Flow type's definitions, loaded while the calling page shows them; null without a Flow type or a provider. */
export function useFlowTypeDefinitions(flowType: string | undefined): FlowTypeDefinitionsState | null {
  const value = useOptionalWebCatalog();
  const shown = useMemo(() => (flowType ? [flowType] : []), [flowType]);
  useShownFlowTypes(value, shown);
  if (!flowType || !value) return null;
  return value.flowTypeDefinitions[flowType] ?? { status: 'loading', value: null, error: '' };
}

/** The definitions of several Flow types, loaded while shown, for controls that read their graphs. */
export function useFlowTypesDefinitions(flowTypes: readonly string[]): FlowTypeDefinitions[] {
  const catalog = useWebCatalog();
  useShownFlowTypes(catalog, flowTypes);
  return flowTypes
    .map((flowType) => catalog.flowTypeDefinitions[flowType]?.value)
    .filter((value): value is FlowTypeDefinitions => value !== null && value !== undefined);
}
