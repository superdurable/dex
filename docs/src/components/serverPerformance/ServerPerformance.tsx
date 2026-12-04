// Copyright (c) 2026 Super Durable, Inc.
//
// Licensed under the Super Durable Source License 1.0.
// You may not use this file except in compliance with the License.
// See the LICENSE file in the repository root.
//
// SPDX-License-Identifier: LicenseRef-Super-Durable-1.0

import React, {type CSSProperties, type ReactNode, type RefObject, useEffect, useRef, useState} from 'react';
import clsx from 'clsx';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

import benchmark from '@site/src/data/server-performance.json';
import styles from './ServerPerformance.module.css';

type InstanceKey = keyof typeof benchmark.instances;
type Measurement = [value: number, text: string];
type PerformanceCopy = (typeof benchmark.copy)['en'];
type PeakRowCopy = {label: string; short?: string; note?: string; format: string};
type LatencyCopy = PerformanceCopy['latency'] & {throughputByRow?: Record<string, string>};

const instanceOrder: InstanceKey[] = ['large', 'xlarge'];

function usePerformanceCopy(): PerformanceCopy {
  const {i18n} = useDocusaurusContext();
  const copies = benchmark.copy as unknown as Record<string, PerformanceCopy>;
  return copies[i18n.currentLocale] ?? copies.en;
}

function fillValueTemplate(template: string, value: string): string {
  return template.replace('{value}', value);
}

function peakRowLabel(row: PeakRowCopy): string {
  return row.note ? `${row.label} · ${row.note}` : row.label;
}

function instanceLabel(instance: InstanceKey): string {
  return `${benchmark.instances[instance].name} · ${benchmark.instances[instance].vcpus} vCPU`;
}

function axisPositionPercent(value: number, axisMax: number): string {
  return `${((value / axisMax) * 100).toFixed(2)}%`;
}

function tickLabel(tick: number): string {
  return tick >= 1000 ? `${tick / 1000}k` : String(tick);
}

type GrowPhase = 'static' | 'waiting' | 'grown';

/** Bars render full on the server; a chart still below the fold grows once when it scrolls into view. */
function useGrowOnceInView(): [RefObject<HTMLDivElement | null>, GrowPhase] {
  const ref = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<GrowPhase>('static');
  useEffect(() => {
    const element = ref.current;
    const isReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!element || isReduced || typeof IntersectionObserver === 'undefined') return undefined;
    if (element.getBoundingClientRect().top < window.innerHeight) return undefined;
    setPhase('waiting');
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      setPhase('grown');
    }, {threshold: 0.3});
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [ref, phase];
}

function AxisTicks({ticks, axisMax}: {ticks: number[]; axisMax: number}): ReactNode {
  return (
    <div className={styles.axis} aria-hidden="true">
      {ticks.map((tick, index) => (
        <span
          key={tick}
          className={clsx(styles.tick, index === 0 && styles.tickFirst)}
          style={{left: axisPositionPercent(tick, axisMax)}}>
          {tickLabel(tick)}
        </span>
      ))}
    </div>
  );
}

function Gridlines({ticks, axisMax}: {ticks: number[]; axisMax: number}): ReactNode {
  return (
    <>
      {ticks.map((tick) => (
        <span key={tick} className={clsx(styles.gridline, tick === 0 && styles.baseline)} style={{left: axisPositionPercent(tick, axisMax)}} />
      ))}
    </>
  );
}

function ServerPerformanceDataTable({summary, header, rows}: {summary: string; header: string[]; rows: string[][]}): ReactNode {
  return (
    <details className={styles.details}>
      <summary>{summary}</summary>
      <table className={styles.table}>
        <thead>
          <tr>
            {header.map((cell) => (
              <th key={cell}>{cell}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.join('|')}>
              {row.map((cell, index) => (
                <td key={header[index]}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

/** Four headline numbers of one Dex Server node, each with the condition it was measured under. */
export function ServerPerformanceHighlights(): ReactNode {
  const copy = usePerformanceCopy().highlights;
  const items = copy.items as Record<string, {suffix?: string; unit: string; meaning: string; condition: string}>;
  return (
    <div className={styles.highlights}>
      <ul className={styles.tiles} aria-label={copy.label}>
        {benchmark.highlights.map((highlight) => {
          const item = items[highlight.id];
          return (
            <li key={highlight.id} className={styles.tile}>
              <span className={styles.tileValue}>
                {highlight.value}
                {item.suffix ? <span className={styles.tileSuffix}>{item.suffix}</span> : null}
              </span>
              <span className={styles.tileUnit}>{item.unit}</span>
              <span className={styles.tileMeaning}>{item.meaning}</span>
              <span className={styles.tileCondition}>{item.condition}</span>
            </li>
          );
        })}
      </ul>
      <p className={styles.caption}>{copy.caption}</p>
    </div>
  );
}

/** Peak throughput of each operation on both instance sizes, as paired horizontal bars in two panels. */
export function ServerPeakThroughputChart(): ReactNode {
  const copy = usePerformanceCopy().peakThroughput;
  const rowCopy = copy.rows as Record<string, PeakRowCopy>;
  const groupCopy = copy.groups as Record<string, string>;
  const [ref, phase] = useGrowOnceInView();
  const groups = benchmark.peakThroughput.groups;
  const rows = groups.flatMap((group) => group.rows);
  const description = `${copy.title}. ${rows
    .map((row) => `${peakRowLabel(rowCopy[row.id])}: ${instanceOrder
      .map((instance) => `${benchmark.instances[instance].name} ${fillValueTemplate(rowCopy[row.id].format, (row[instance] as Measurement)[1])}`)
      .join(', ')}`)
    .join('; ')}.`;
  return (
    <figure className={clsx('exec-diagram', styles.figure)}>
      <div className={styles.title}>{copy.title}</div>
      <div className={styles.legend} aria-hidden="true">
        {instanceOrder.map((instance) => (
          <span key={instance} className={styles.legendItem}>
            <span className={clsx(styles.swatch, styles[instance])} />
            {instanceLabel(instance)}
          </span>
        ))}
      </div>
      <div ref={ref} className={clsx(styles.chart, styles[phase])} role="img" aria-label={description}>
        {groups.map((group) => (
          <div key={group.id} className={styles.panel}>
            <div className={styles.panelTitle}>{groupCopy[group.id]}</div>
            {group.rows.map((row) => {
              const label = rowCopy[row.id];
              return (
                <div key={row.id} className={styles.row}>
                  <div className={styles.rowLabel}>
                    {label.short ?? label.label}
                    {label.note ? <small>{label.note}</small> : null}
                  </div>
                  <div className={clsx(styles.plot, styles.barPlot)}>
                    <Gridlines ticks={group.ticks} axisMax={group.axisMax} />
                    {instanceOrder.map((instance) => {
                      const [value, text] = row[instance] as Measurement;
                      const width = axisPositionPercent(value, group.axisMax);
                      return (
                        <div key={instance} className={styles.barTrack}>
                          <span className={clsx(styles.bar, styles[instance])} style={{width}} />
                          <span className={styles.value} style={{left: width}}>
                            {text}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            <div className={styles.row}>
              <div className={styles.axisTitle}>{copy.axis}</div>
              <AxisTicks ticks={group.ticks} axisMax={group.axisMax} />
            </div>
          </div>
        ))}
      </div>
      <p className={styles.caption}>{copy.caption}</p>
      <ServerPerformanceDataTable
        summary={copy.tableLabel}
        header={copy.tableHeader}
        rows={rows.map((row) => [
          peakRowLabel(rowCopy[row.id]),
          ...instanceOrder.map((instance) => fillValueTemplate(rowCopy[row.id].format, (row[instance] as Measurement)[1])),
        ])}
      />
    </figure>
  );
}

/** p50 to p99 latency at about half of peak throughput, as ranges in a slow and a fast panel. */
export function ServerLatencyChart(): ReactNode {
  const copy = usePerformanceCopy().latency as LatencyCopy;
  const rowCopy = copy.rows as Record<string, string>;
  const [ref, phase] = useGrowOnceInView();
  const groups = benchmark.latency.groups;
  const throughputText = (id: string, value: string): string => fillValueTemplate(copy.throughputByRow?.[id] ?? copy.throughput, value);
  const rows = groups.flatMap((group) => group.rows);
  const instanceText = (row: (typeof rows)[number]): string => {
    const name = benchmark.instances[row.instance as InstanceKey].name;
    return 'clients' in row ? `${name} · ${fillValueTemplate(copy.clients, row.clients as string)}` : name;
  };
  const description = `${copy.title}. ${rows
    .map((row) => `${rowCopy[row.id]}, ${instanceText(row)}, ${throughputText(row.id, row.throughput)}: p50 ${row.p50[1]} ${copy.unit}, p99 ${row.p99[1]} ${copy.unit}`)
    .join('; ')}.`;
  return (
    <figure className={clsx('exec-diagram', styles.figure)}>
      <div className={styles.title}>{copy.title}</div>
      <div className={styles.legend} aria-hidden="true">
        <span className={styles.legendItem}>
          <span className={clsx(styles.dot, styles.dotP50)} />
          p50
        </span>
        <span className={styles.legendItem}>
          <span className={clsx(styles.dot, styles.dotP99)} />
          p99
        </span>
      </div>
      <div ref={ref} className={clsx(styles.chart, styles[phase])} role="img" aria-label={description}>
        {groups.map((group) => (
          <div key={group.id} className={styles.panel}>
            <div className={styles.panelTitle}>{(copy.groups as Record<string, string>)[group.id]}</div>
            {group.rows.map((row) => {
              const instance = row.instance as InstanceKey;
              const clients = 'clients' in row ? fillValueTemplate(copy.clients, row.clients as string) : undefined;
              const p50 = axisPositionPercent(row.p50[0] as number, group.axisMax);
              const p99 = axisPositionPercent(row.p99[0] as number, group.axisMax);
              return (
                <div key={`${row.id}-${instance}`} className={styles.row}>
                  <div className={styles.rowLabel}>
                    {rowCopy[row.id]} · {benchmark.instances[instance].name}
                    <small>
                      {throughputText(row.id, row.throughput)}
                      {clients ? ` · ${clients}` : ''}
                    </small>
                  </div>
                  <div className={clsx(styles.plot, styles.rangePlot)}>
                    <Gridlines ticks={group.ticks} axisMax={group.axisMax} />
                    <span
                      className={styles.range}
                      style={{left: p50, width: `calc(${p99} - ${p50})`} as CSSProperties}
                    />
                    <span className={clsx(styles.dot, styles.dotP50, styles.rangeDot)} style={{left: p50}} />
                    <span className={clsx(styles.dot, styles.dotP99, styles.rangeDot)} style={{left: p99}} />
                    <span className={clsx(styles.value, styles.valueBefore)} style={{left: p50}}>
                      {row.p50[1]}
                    </span>
                    <span className={clsx(styles.value, styles.valueAfter)} style={{left: p99}}>
                      {row.p99[1]}
                    </span>
                  </div>
                </div>
              );
            })}
            <div className={styles.row}>
              <div className={styles.axisTitle}>{copy.axis}</div>
              <AxisTicks ticks={group.ticks} axisMax={group.axisMax} />
            </div>
          </div>
        ))}
      </div>
      <p className={styles.caption}>{copy.caption}</p>
      <ServerPerformanceDataTable
        summary={copy.tableLabel}
        header={copy.tableHeader}
        rows={rows.map((row) => [
          rowCopy[row.id],
          instanceText(row),
          throughputText(row.id, row.throughput),
          row.p50[1] as string,
          row.p99[1] as string,
        ])}
      />
    </figure>
  );
}
