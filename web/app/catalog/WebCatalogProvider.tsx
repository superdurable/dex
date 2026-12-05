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
import {
  evictFlowTypeDefinitions,
  fetchFlowDefinitionTypeList,
  fetchFlowTypeDefinitions,
  MAX_CACHED_FLOW_TYPES,
} from './flowTypeDefinitionCache';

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
  /** Rereads the list and changed Flow types; isExplicit, a reader's retry, also rereads those without a revision. */
  refreshFlowTypes: (isExplicit?: boolean) => Promise<void>;
  /** The Flow types that pages currently show. */
  flowTypeDefinitions: Readonly<Record<string, FlowTypeDefinitionsState>>;
  /** Keeps these Flow types loaded until the returned function runs; the last leaver stops its read. */
  subscribeFlowTypeDefinitions: (flowTypes: readonly string[]) => () => void;
  error: string;
  definitionUpdateKey: number;
  /** True from a FLOW_DEFINITION_CHANGED answer until the refreshed definitions are in place. */
  isDefinitionRefreshPending: boolean;
  /** Starts one definition refresh for FLOW_DEFINITION_CHANGED, reading again only the request's Flow types when given. */
  handleDefinitionError: (error: unknown, flowTypesOfRequest?: readonly string[]) => boolean;
}

/** One read of the server protocol; a caller acts on it only while isLatest() is true. */
export interface ServerProtocolRead {
  version: number;
  /** False once a newer read started, so an older answer cannot open a dialog. */
  isLatest: () => boolean;
}

/** Which answer a Flow type wants; a read for another target is out of date. */
interface FlowTypeReadTarget {
  /** The storage revision the list names; empty when unknown. */
  listedRevision: string;
  /** Bumped by a FLOW_DEFINITION_CHANGED answer about the Flow type, or a reader's retry without a revision. */
  rereadCount: number;
}

/** What the Provider last committed for one Flow type. */
interface CommittedFlowType extends FlowTypeReadTarget {
  /** A failed or missing answer holds only for the list read it was made under. */
  listGeneration: number;
  status: FlowTypeDefinitionsState['status'];
}

/** One Flow type read in flight. */
interface FlowTypeLoad extends FlowTypeReadTarget {
  controller: AbortController;
  promise: Promise<void>;
}

const LOADING_FLOW_TYPE: FlowTypeDefinitionsState = { status: 'loading', value: null, error: '' };

/** How long a list read in flight answers a navigation without another read. */
const RECENT_LIST_READ_MS = 1000;

/**
 * How long after a list that left out a shown Flow type the confirming read may start. Dex Web's server answers list
 * reads for a second with one listing, so a confirmation waits past that.
 */
const OMISSION_CONFIRMATION_DELAY_MS = 1100;

const isSameReadTarget = (left: FlowTypeReadTarget, right: FlowTypeReadTarget) => (
  left.listedRevision === right.listedRevision && left.rereadCount === right.rereadCount
);

const WebCatalogContext = createContext<WebCatalogValue | null>(null);

/**
 * Loads Flow definitions only when a page needs them.
 *
 * The app reads the Flow type list once. A run page reads its own Flow type, and only pages that list
 * every v2 contract, such as Work Queue, read every Flow type, one request per Flow type.
 * The list is read again on each navigation, and only Flow types whose revision changed are read again.
 * A Flow type without a storage revision keeps its definitions for the page session, as before revisions existed.
 * Each Flow type wants one read target, its listed revision and reread count; any other answer is out of date.
 */
export function WebCatalogProvider({ children }: { children: ReactNode }) {
  const [flowTypes, setFlowTypes] = useState<FlowDefinitionTypeList | null>(null);
  const [error, setError] = useState('');
  const [ready, setReady] = useState(false);
  const [flowTypeDefinitions, setFlowTypeDefinitions] = useState<Record<string, FlowTypeDefinitionsState>>({});
  const [definitionUpdateKey, setDefinitionUpdateKey] = useState(0);
  const [isDefinitionRefreshPending, setIsDefinitionRefreshPending] = useState(false);
  const [notice, setNotice] = useState('');
  const [listNotice, setListNotice] = useState('');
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
  const listReadStartedAt = useRef(0);
  // Shown Flow types that a complete list left out, each with the time from which a list read may confirm it.
  const unconfirmedOmissions = useRef(new Map<string, number>());
  const omissionConfirmationTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const subscriberCounts = useRef(new Map<string, number>());
  // Flow types no page shows, oldest first; past the cap, the oldest are forgotten.
  const unshownFlowTypes = useRef(new Set<string>());
  const rereadCounts = useRef(new Map<string, number>());
  const flowTypeLoads = useRef(new Map<string, FlowTypeLoad>());
  const committedFlowTypes = useRef(new Map<string, CommittedFlowType>());
  const definitionRefresh = useRef<Promise<void> | null>(null);
  // The Flow types the running definition refresh already reads again; each is read once per refresh.
  const refreshedConflictFlowTypes = useRef(new Set<string>());
  const hasConflictDuringRefresh = useRef(false);
  // Each load takes a number; only the newest load of a kind may apply, so a slow older answer never wins.
  const latestLoads = useRef(new Map<string, number>());
  const loadCount = useRef(0);
  const startLoad = useCallback((kind: string) => {
    loadCount.current += 1;
    latestLoads.current.set(kind, loadCount.current);
    const load = loadCount.current;
    return () => latestLoads.current.get(kind) === load;
  }, []);

  /** Reads one Flow type for target; a newer read of the same Flow type aborts this one, so its answer never applies. */
  const loadFlowType = useCallback((flowType: string, target: FlowTypeReadTarget, requestedRevision: string) => {
    flowTypeLoads.current.get(flowType)?.controller.abort();
    const controller = new AbortController();
    const generation = listGeneration.current;
    const isCurrent = () => flowTypeLoads.current.get(flowType)?.controller === controller;
    // A new target makes the older answer out of date, so nothing uses it while this read runs.
    // A retry of the same target keeps its failed or missing answer, which holds no value, until the new one.
    const committed = committedFlowTypes.current.get(flowType);
    const isRetry = committed !== undefined && isSameReadTarget(committed, target);
    setFlowTypeDefinitions((current) => (isRetry && current[flowType]
      ? current
      : { ...current, [flowType]: LOADING_FLOW_TYPE }));
    const commit = (state: FlowTypeDefinitionsState) => {
      committedFlowTypes.current.set(flowType, { ...target, listGeneration: generation, status: state.status });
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
        commit({ status: 'failed', value: null, error: message });
      } finally {
        if (isCurrent()) flowTypeLoads.current.delete(flowType);
      }
    })();
    flowTypeLoads.current.set(flowType, { ...target, controller, promise });
    return promise;
  }, []);

  // Reads a shown Flow type unless its answer for the wanted target still holds; see isSettledAnswerCurrent below.
  const syncFlowType = useCallback((flowType: string): Promise<void> => {
    if (listGeneration.current === 0) return Promise.resolve();
    const entry = listedFlowTypes.current?.flowTypes.find((candidate) => candidate.flowType === flowType);
    const target = { listedRevision: entry?.revision ?? '', rereadCount: rereadCounts.current.get(flowType) ?? 0 };
    const inFlight = flowTypeLoads.current.get(flowType);
    if (inFlight && isSameReadTarget(inFlight, target)) return inFlight.promise;
    const committed = committedFlowTypes.current.get(flowType);
    // Ready holds across list reads, and so does missing for an unlisted Flow type; others hold for one list read.
    const isSettledAnswerCurrent = committed !== undefined && isSameReadTarget(committed, target)
      && (committed.status === 'ready' || (committed.status === 'missing' && entry === undefined)
        || committed.listGeneration === listGeneration.current);
    if (isSettledAnswerCurrent) return Promise.resolve();
    // Reading an unchanged revision again skips the revision, so Dex Web reads the current definition.
    const isRereadOfRevision = committed !== undefined && committed.listedRevision === target.listedRevision
      && committed.rereadCount !== target.rereadCount;
    return loadFlowType(flowType, target, isRereadOfRevision ? '' : target.listedRevision);
  }, [loadFlowType]);

  const syncShownFlowTypes = useCallback(() => Promise.all(
    [...subscriberCounts.current.keys()].map((flowType) => syncFlowType(flowType)),
  ), [syncFlowType]);

  const rereadFlowTypes = useCallback((flowTypes: Iterable<string>) => {
    for (const flowType of flowTypes) rereadCounts.current.set(flowType, (rereadCounts.current.get(flowType) ?? 0) + 1);
  }, []);

  /** Forgets everything about Flow types that no page shows. */
  const forgetFlowTypes = useCallback((flowTypes: readonly string[]) => {
    const left = flowTypes.filter((flowType) => !subscriberCounts.current.has(flowType));
    if (left.length === 0) return;
    for (const flowType of left) {
      committedFlowTypes.current.delete(flowType);
      rereadCounts.current.delete(flowType);
      unshownFlowTypes.current.delete(flowType);
    }
    setFlowTypeDefinitions((current) => {
      if (!left.some((flowType) => flowType in current)) return current;
      const kept = { ...current };
      for (const flowType of left) delete kept[flowType];
      return kept;
    });
  }, []);

  /**
   * Reads the Flow type list once; a read that answers after the Provider unmounted sets nothing.
   * It resolves once the list and its generation are in place; the shown Flow types then sync on their own.
   */
  const startFlowTypeListRead = useCallback((): Promise<void> => {
    const startedAt = Date.now();
    const read = (async () => {
      try {
        const answered = await fetchFlowDefinitionTypeList();
        if (!isMounted.current) return;
        const isComplete = (answered.sourceErrors ?? []).length === 0;
        const answeredFlowTypes = new Set(answered.flowTypes.map((entry) => entry.flowType));
        const omitted = (listedFlowTypes.current?.flowTypes ?? [])
          .filter((entry) => !answeredFlowTypes.has(entry.flowType));
        // A partial list keeps every omission. A complete one drops a shown Flow type only once a later,
        // independent read agrees; Dex Web's server may answer reads within a second with one listing.
        const isConfirmed = (flowType: string) => startedAt >= (unconfirmedOmissions.current.get(flowType) ?? Infinity);
        const kept = isComplete
          ? omitted.filter((entry) => subscriberCounts.current.has(entry.flowType) && !isConfirmed(entry.flowType))
          : omitted;
        const keptFlowTypes = kept.map((entry) => entry.flowType);
        if (isComplete) {
          const confirmableAt = Date.now() + OMISSION_CONFIRMATION_DELAY_MS;
          unconfirmedOmissions.current = new Map(keptFlowTypes.map((flowType) => [
            flowType, unconfirmedOmissions.current.get(flowType) ?? confirmableAt,
          ]));
          scheduleOmissionConfirmation();
        }
        const list = kept.length === 0 ? answered : {
          ...answered,
          flowTypes: [...answered.flowTypes, ...kept]
            .sort((left, right) => (left.flowType < right.flowType ? -1 : left.flowType > right.flowType ? 1 : 0)),
        };
        listedFlowTypes.current = list;
        setFlowTypes(list);
        setError('');
        setListNotice(kept.length === 0 ? '' : isComplete
          ? `Dex Web is verifying Flow types the list left out: ${keptFlowTypes.join(', ')}`
          : `Some Flow types could not be confirmed, so Dex Web keeps their last known definitions: ${keptFlowTypes.join(', ')}`);
        // Only a complete list proves that a Flow type left or a revision was superseded.
        if (isComplete) {
          evictFlowTypeDefinitions(list);
          const listed = new Set(list.flowTypes.map((entry) => entry.flowType));
          forgetFlowTypes([...committedFlowTypes.current.keys()].filter((flowType) => !listed.has(flowType)));
        }
      } catch (loadError) {
        if (!isMounted.current) return;
        const message = loadError instanceof Error ? loadError.message : 'Dex Web catalog failed to load';
        // A failed reread keeps the last list, so a page that shows it stays usable.
        if (listedFlowTypes.current === null) setError(message);
        else setListNotice(`Dex Web could not refresh the Flow type list, so it shows the last one: ${message}`);
      }
      listGeneration.current += 1;
      setReady(true);
      void syncShownFlowTypes();
    })();
    listRead.current = read;
    listReadStartedAt.current = startedAt;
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

    /** Reads the list again once every unconfirmed omission may be confirmed. */
    function scheduleOmissionConfirmation() {
      if (omissionConfirmationTimer.current) clearTimeout(omissionConfirmationTimer.current);
      omissionConfirmationTimer.current = null;
      if (unconfirmedOmissions.current.size === 0) return;
      const confirmableAt = Math.max(...unconfirmedOmissions.current.values());
      omissionConfirmationTimer.current = setTimeout(() => {
        omissionConfirmationTimer.current = null;
        if (!isMounted.current) return;
        // Timers may fire a millisecond before Date.now() reaches the deadline; a read then would confirm nothing.
        if (Date.now() < confirmableAt) scheduleOmissionConfirmation();
        else if (listRead.current) isListRereadPending.current = true;
        else void startFlowTypeListRead();
      }, Math.max(0, confirmableAt - Date.now()));
    }
  }, [forgetFlowTypes, syncShownFlowTypes]);

  /**
   * Resolves once a fresh enough list read is in place; navigations during a read share one reread.
   * A read in flight for under a second is fresh enough, so a redirect right after a navigation reads nothing more.
   */
  const rereadFlowTypeList = useCallback((mayReuseRecentRead = true): Promise<void> => {
    const inFlight = listRead.current;
    if (!inFlight) return startFlowTypeListRead();
    if (mayReuseRecentRead && Date.now() - listReadStartedAt.current < RECENT_LIST_READ_MS) return inFlight;
    isListRereadPending.current = true;
    return inFlight.then(() => listRead.current ?? undefined);
  }, [startFlowTypeListRead]);

  const refreshFlowTypes = useCallback(async (isExplicit = false): Promise<void> => {
    await rereadFlowTypeList();
    if (!isExplicit || !isMounted.current) return;
    // The reader asked, so Flow types without a storage revision are read again too.
    rereadFlowTypes([...subscriberCounts.current.keys()].filter((flowType) => !listedFlowTypes.current?.flowTypes
      .some((entry) => entry.flowType === flowType && (entry.revision ?? '') !== '')));
    await syncShownFlowTypes();
  }, [rereadFlowTypeList, rereadFlowTypes, syncShownFlowTypes]);

  useEffect(() => {
    isMounted.current = true;
    // The rail's effect may have started the first read in this commit already.
    if (!listRead.current) void startFlowTypeListRead();
    const loads = flowTypeLoads.current;
    return () => {
      isMounted.current = false;
      listRead.current = null;
      isListRereadPending.current = false;
      if (omissionConfirmationTimer.current) clearTimeout(omissionConfirmationTimer.current);
      omissionConfirmationTimer.current = null;
      for (const load of loads.values()) load.controller.abort();
      loads.clear();
    };
  }, [startFlowTypeListRead]);

  const subscribeFlowTypeDefinitions = useCallback((requested: readonly string[]) => {
    const shown = [...new Set(requested)].filter((flowType) => flowType !== '');
    for (const flowType of shown) {
      subscriberCounts.current.set(flowType, (subscriberCounts.current.get(flowType) ?? 0) + 1);
      unshownFlowTypes.current.delete(flowType);
    }
    // A navigation rereads the list in the same commit, so these Flow types sync once that read answers.
    queueMicrotask(() => {
      const syncSubscribed = () => {
        for (const flowType of shown) {
          if (subscriberCounts.current.has(flowType)) void syncFlowType(flowType);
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
        unshownFlowTypes.current.add(flowType);
        // A page that subscribes again in the same commit keeps the read.
        queueMicrotask(() => {
          if (!subscriberCounts.current.has(flowType)) flowTypeLoads.current.get(flowType)?.controller.abort();
        });
      }
      const overflow = [...unshownFlowTypes.current].slice(0, Math.max(0, unshownFlowTypes.current.size - MAX_CACHED_FLOW_TYPES));
      forgetFlowTypes(overflow);
    };
  }, [forgetFlowTypes, syncFlowType]);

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

  const handleDefinitionError = useCallback((failedRequest: unknown, flowTypesOfRequest?: readonly string[]) => {
    if (!(failedRequest instanceof DexAPIError) || failedRequest.code !== 'FLOW_DEFINITION_CHANGED') {
      return false;
    }
    setNotice('Flow Definition updated. Review the refreshed definition and confirm the operation again.');
    // Only the Flow types of the failed request are read again, each once per refresh.
    const named = (flowTypesOfRequest ?? [...subscriberCounts.current.keys()])
      .filter((flowType) => !refreshedConflictFlowTypes.current.has(flowType));
    for (const flowType of named) refreshedConflictFlowTypes.current.add(flowType);
    rereadFlowTypes(named);
    // One refresh answers every conflict that arrives while it runs; a newly named Flow type syncs once more.
    if (definitionRefresh.current) {
      if (named.length > 0) hasConflictDuringRefresh.current = true;
      return true;
    }
    setIsDefinitionRefreshPending(true);
    const refresh = (async () => {
      // The conflict is newer than any read in flight, so the refresh needs a read that starts after it.
      await rereadFlowTypeList(false);
      do {
        hasConflictDuringRefresh.current = false;
        await syncShownFlowTypes();
      } while (hasConflictDuringRefresh.current && isMounted.current);
    })()
      .then(() => undefined, () => undefined)
      .finally(() => {
        definitionRefresh.current = null;
        refreshedConflictFlowTypes.current = new Set();
        if (!isMounted.current) return;
        // A conflict between the last sync and here still gets its read.
        if (hasConflictDuringRefresh.current) void syncShownFlowTypes();
        setIsDefinitionRefreshPending(false);
        setDefinitionUpdateKey((current) => current + 1);
      });
    definitionRefresh.current = refresh;
    return true;
  }, [rereadFlowTypeList, rereadFlowTypes, syncShownFlowTypes]);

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
    serverProtocolVersion,
    subscribeFlowTypeDefinitions,
  ]);

  return (
    <WebCatalogContext.Provider value={value}>
      {notice && <div className="error-banner" role="status">{notice}</div>}
      {listNotice && <div className="error-banner" role="status">{listNotice}</div>}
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

/**
 * The contracts to render, so the page stays mounted while a Flow type reloads. Null until the contracts first settle.
 *
 * Each Flow type shows its newest loaded entry. A reloading Flow type keeps its last entry; so does one whose read
 * failed, marked with definitionLoadError so its controls send nothing. A Flow type the list no longer names leaves.
 * Controls send the definitionRevision of the entry they render, so out-of-date input gets FLOW_DEFINITION_CHANGED.
 */
export function useLastSettledV2Contracts(
  contracts: FlowTypeV2Contracts,
): (Omit<FlowTypeV2Contracts, 'flows'> & { flows: RenderedV2CatalogEntry[] }) | null {
  const { flowTypeDefinitions, flowTypes } = useWebCatalog();
  const [loadedEntries, setLoadedEntries] = useState<ReadonlyMap<string, V2CatalogEntry>>(new Map());
  const [hasSettled, setHasSettled] = useState(false);
  if (contracts.isSettled && !hasSettled) setHasSettled(true);
  const listed = flowTypes === null ? null : new Set(flowTypes.flowTypes.map((entry) => entry.flowType));
  if (contracts.flows.some((entry) => loadedEntries.get(entry.flowType) !== entry)
    || (listed !== null && [...loadedEntries.keys()].some((flowType) => !listed.has(flowType)))) {
    const next = new Map(loadedEntries);
    for (const entry of contracts.flows) next.set(entry.flowType, entry);
    for (const flowType of next.keys()) if (listed !== null && !listed.has(flowType)) next.delete(flowType);
    setLoadedEntries(next);
  }
  return useMemo(() => {
    if (!contracts.isSettled && !hasSettled) return null;
    const shown = new Set(contracts.flows.map((entry) => entry.flowType));
    const isListed = (flowType: string) => flowTypes === null
      || flowTypes.flowTypes.some((entry) => entry.flowType === flowType);
    const kept: RenderedV2CatalogEntry[] = [];
    for (const entry of loadedEntries.values()) {
      const state = flowTypeDefinitions[entry.flowType];
      if (shown.has(entry.flowType) || !isListed(entry.flowType)) continue;
      if (state?.status === 'loading') kept.push(entry);
      if (state?.status === 'failed') kept.push({ ...entry, definitionLoadError: state.error });
    }
    if (contracts.isSettled && kept.length === 0) return contracts;
    const flows = [...contracts.flows, ...kept]
      .sort((left, right) => (left.flowType < right.flowType ? -1 : left.flowType > right.flowType ? 1 : 0));
    return { ...contracts, isSettled: true, flows };
  }, [contracts, flowTypeDefinitions, flowTypes, hasSettled, loadedEntries]);
}

/** A rendered contract; definitionLoadError says its newest read failed, so it shows the last loaded one. */
export interface RenderedV2CatalogEntry extends V2CatalogEntry {
  definitionLoadError?: string;
  /** True while a newer read of the definition runs; controls that send wait for it. */
  isDefinitionLoading?: boolean;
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
