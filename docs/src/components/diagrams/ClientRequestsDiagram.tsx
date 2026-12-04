/*
 * Copyright (c) 2026 Super Durable, Inc.
 *
 * Licensed under the Super Durable Source License 1.0.
 * You may not use this file except in compliance with the License.
 * See the LICENSE file in the repository root.
 *
 * SPDX-License-Identifier: LicenseRef-Super-Durable-1.0
 */

import React, {type ReactNode, useEffect, useRef, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import type {LucideIcon} from 'lucide-react';
import {Cpu, Laptop, Pause, Play, Server} from 'lucide-react';

import {DiagramIcon, IconBadge} from '../conceptDiagram/ConceptDiagram';
import conceptStyles from '../conceptDiagram/ConceptDiagram.module.css';
import styles from './ClientRequestsDiagram.module.css';

/** One trip of a request or reply along an arrow; the delay is from the start of its row. */
type Trip = {direction: 'right' | 'left'; delayMs: number};
type Row = {
  call?: string;
  client?: string;
  clientToServer: Trip[];
  server: string;
  serverToWorker: Trip[];
  worker?: string;
  isWorkerIdle?: boolean;
};
type Copy = {
  lanes: {client: string; server: string; worker: string};
  roles: {client: string; server: string; worker: string};
  rows: Row[];
  pause: string;
  play: string;
};

const ROW_MS = 1800;

function rows(text: {
  saves: string;
  returned: string;
  dispatches: string;
  runsStep: string;
  routes: string;
  runsRpc: string;
  reads: string;
  notNeeded: string;
  answers: string;
  completes: string;
  relays: string;
  writes: string;
}): Row[] {
  return [
    {
      call: 'StartFlow',
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 700}],
      server: text.saves,
      serverToWorker: [],
    },
    {
      client: text.returned,
      clientToServer: [],
      server: text.dispatches,
      serverToWorker: [{direction: 'right', delayMs: 200}],
      worker: text.runsStep,
    },
    {
      call: 'InvokeRPC',
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 1200}],
      server: text.routes,
      serverToWorker: [{direction: 'right', delayMs: 400}, {direction: 'left', delayMs: 800}],
      worker: text.runsRpc,
    },
    {
      call: 'GetAttributes',
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 700}],
      server: text.reads,
      serverToWorker: [],
      worker: text.notNeeded,
      isWorkerIdle: true,
    },
    {
      call: 'WaitForStepCompletion',
      clientToServer: [{direction: 'right', delayMs: 0}, {direction: 'left', delayMs: 1200}],
      server: text.answers,
      serverToWorker: [{direction: 'left', delayMs: 600}],
      worker: text.completes,
    },
    {
      call: 'ReadStream',
      clientToServer: [{direction: 'left', delayMs: 700}],
      server: text.relays,
      serverToWorker: [{direction: 'left', delayMs: 200}],
      worker: text.writes,
    },
  ];
}

const EN: Copy = {
  lanes: {client: 'Client', server: 'Dex Server', worker: 'Worker'},
  roles: {client: 'In your API service', server: 'Saves Flow state', worker: 'Runs Flow code'},
  rows: rows({
    saves: 'Saves the Flow',
    returned: 'Already returned',
    dispatches: 'Dispatches a Step',
    runsStep: 'Runs the Step',
    routes: 'Routes the call',
    runsRpc: 'Runs the RPC handler',
    reads: 'Reads saved values',
    notNeeded: 'Not needed',
    answers: 'Answers when the Step completes',
    completes: 'Completes the Step',
    relays: 'Relays updates',
    writes: 'Writes progress',
  }),
  pause: 'Pause',
  play: 'Play',
};

const ZH: Copy = {
  lanes: {client: 'Client', server: 'Dex Server', worker: 'Worker'},
  roles: {client: '在你的 API 服务里', server: '保存 Flow 状态', worker: '运行 Flow 代码'},
  rows: rows({
    saves: '保存 Flow',
    returned: '已经返回',
    dispatches: '派发 Step',
    runsStep: '运行 Step',
    routes: '转交调用',
    runsRpc: '运行 RPC handler',
    reads: '读取已保存的值',
    notNeeded: '不需要',
    answers: 'Step 完成时返回',
    completes: '完成 Step',
    relays: '转发更新',
    writes: '写入进度',
  }),
  pause: '暂停',
  play: '播放',
};

function usePrefersReducedMotion(): boolean {
  const [isReduced, setIsReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    setIsReduced(query.matches);
    const onChange = (): void => setIsReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return isReduced;
}

/** Tracks whether the element is on screen, so the loop does not run off-screen. */
function useIsVisible(ref: React.RefObject<HTMLElement>): boolean {
  const [isVisible, setIsVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined' || !ref.current) {
      setIsVisible(true);
      return undefined;
    }
    const observer = new IntersectionObserver((entries) => {
      setIsVisible(entries.some((entry) => entry.isIntersecting));
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [ref]);
  return isVisible;
}

/** The active row index, or null when every row is shown at once (before start and with reduced motion). */
function useActiveRow(rowCount: number, isRunning: boolean): number | null {
  const [active, setActive] = useState<number | null>(null);
  useEffect(() => {
    if (!isRunning) return undefined;
    setActive((current) => current ?? 0);
    const timer = window.setInterval(() => {
      setActive((current) => ((current ?? -1) + 1) % rowCount);
    }, ROW_MS);
    return () => window.clearInterval(timer);
  }, [rowCount, isRunning]);
  return active;
}

function Lane({icon, title, role, isAccent}: {icon: LucideIcon; title: string; role: string; isAccent?: boolean}): ReactNode {
  return (
    <div className={clsx(styles.lane, isAccent && styles.laneAccent)}>
      <IconBadge icon={icon} tone={isAccent ? 'accent' : 'neutral'} isSolid={isAccent} isSmall />
      <span className={styles.laneText}>
        <b className={styles.laneTitle}>{title}</b>
        <span className={styles.laneRole}>{role}</span>
      </span>
    </div>
  );
}

function Link({trips, isMoving}: {trips: Trip[]; isMoving: boolean}): ReactNode {
  if (trips.length === 0) return <span className={styles.link} />;
  const hasRight = trips.some((trip) => trip.direction === 'right');
  const hasLeft = trips.some((trip) => trip.direction === 'left');
  return (
    <span className={clsx(styles.link, styles.linkDrawn, hasRight && styles.headRight, hasLeft && styles.headLeft)}>
      <span className={styles.line} />
      {isMoving
        ? trips.map((trip) => (
            <span
              key={`${trip.direction}-${trip.delayMs}`}
              className={clsx(styles.dot, trip.direction === 'right' ? styles.dotRight : styles.dotLeft)}
              style={{animationDelay: `${trip.delayMs}ms`}}
            />
          ))
        : null}
    </span>
  );
}

/**
 * The Client's calls, one row at a time: each goes to Dex Server, and only some reach a Worker.
 * With reduced motion, or before it scrolls into view, every row shows at once.
 */
export default function ClientRequestsDiagram({markdownDescription}: {markdownDescription: string}): ReactNode {
  const {i18n} = useDocusaurusContext();
  const copy = i18n.currentLocale === 'zh-Hans' ? ZH : EN;
  const figureRef = useRef<HTMLElement>(null);
  const isReduced = usePrefersReducedMotion();
  const isVisible = useIsVisible(figureRef);
  const [isPaused, setIsPaused] = useState(false);
  const active = useActiveRow(copy.rows.length, !isReduced && isVisible && !isPaused);
  const shownActive = isReduced ? null : active;
  return (
    <figure ref={figureRef} className={clsx('exec-diagram', styles.figure)}>
      <div className={conceptStyles.root} role="img" aria-label={markdownDescription}>
        <div className={styles.grid}>
          <span />
          <Lane icon={Laptop} title={copy.lanes.client} role={copy.roles.client} />
          <span />
          <Lane icon={Server} title={copy.lanes.server} role={copy.roles.server} isAccent />
          <span />
          <Lane icon={Cpu} title={copy.lanes.worker} role={copy.roles.worker} />
          {copy.rows.map((row, index) => {
            const isActive = shownActive === index;
            const isDim = shownActive !== null && !isActive;
            const rowClass = clsx(styles.cell, isActive && styles.active, isDim && styles.dim);
            return (
              <React.Fragment key={row.call ?? row.server}>
                <span className={clsx(rowClass, styles.number)}>{index + 1}</span>
                <span className={clsx(rowClass, styles.clientCell)}>
                  {row.call ? <code className={styles.call}>{row.call}</code> : <span className={styles.muted}>{row.client}</span>}
                </span>
                <span className={clsx(rowClass, styles.linkCell)}>
                  <Link trips={row.clientToServer} isMoving={isActive} />
                </span>
                <span className={clsx(rowClass, styles.serverCell)}>{row.server}</span>
                <span className={clsx(rowClass, styles.linkCell)}>
                  <Link trips={row.serverToWorker} isMoving={isActive} />
                </span>
                <span className={clsx(rowClass, styles.workerCell, row.isWorkerIdle && styles.muted)}>{row.worker}</span>
              </React.Fragment>
            );
          })}
        </div>
      </div>
      {!isReduced ? (
        <figcaption className={styles.controls}>
          <button type="button" className={styles.toggle} onClick={() => setIsPaused((paused) => !paused)}>
            <DiagramIcon icon={isPaused ? Play : Pause} size={13} />
            {isPaused ? copy.play : copy.pause}
          </button>
        </figcaption>
      ) : null}
    </figure>
  );
}
