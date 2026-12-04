import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

const referenceComponents = [
  {component: 'server', label: 'Server (server-zd)'},
  {component: 'cli', label: 'CLI (dexcli)'},
  {component: 'web', label: 'Web (Dex Web)'},
  {component: 'go', label: 'Go SDK'},
  {component: 'python', label: 'Python SDK'},
  {component: 'java', label: 'Java SDK'},
  {component: 'typescript', label: 'TypeScript SDK'},
  {component: 'rust', label: 'Rust SDK'},
  {component: 'agents', label: 'Agents packages'},
  {component: 'dex-app', label: 'Managed Dex App'},
];

// Group headers only expand and collapse; each group's first item is its overview, labeled Overview.
const sidebars: SidebarsConfig = {
  docs: [
    {
      type: 'category',
      label: 'Start here',
      customProps: {section: 'intro'},
      items: [
        // The docs home renders without a sidebar (displayed_sidebar: null) but is listed here.
        'index',
        'install',
        'quick-start/index',
        'build-with-ai/agent-skills',
      ],
    },
    {
      type: 'category',
      label: 'Concepts',
      customProps: {section: 'concepts'},
      items: [
        'concepts/index',
        'concepts/flow/index',
        'concepts/step/index',
        'concepts/primitives/attribute',
        'concepts/primitives/rpc',
        'concepts/primitives/channel',
        'concepts/primitives/stream',
        'concepts/primitives/timer',
        'concepts/primitives/subflow',
        'concepts/client',
        'concepts/connector',
      ],
    },
    {
      type: 'category',
      label: 'Build AI Agents',
      customProps: {section: 'agent-frameworks'},
      items: [
        'agent-frameworks',
        'agent-frameworks/quick-start',
        'agent-frameworks/add-to-your-agent',
        'agent-frameworks/framework-support',
        'agent-frameworks/how-it-works',
        'agent-frameworks/production',
        'agent-frameworks/sessions',
        'agent-frameworks/tool-calls',
        'agent-frameworks/approvals',
        'agent-frameworks/connectors-as-tools',
        'agent-frameworks/built-in-agent-loop',
        'agent-frameworks/framework-details',
      ],
    },
    {
      type: 'category',
      label: 'Design Patterns',
      customProps: {section: 'design-patterns'},
      // The overview page has one section per group, in the same order.
      items: [
        'design-patterns/index',
        'design-patterns/workflow-dsl',
        {
          type: 'category',
          label: 'Parallel Steps',
          items: [
            'design-patterns/parallel/static',
            'design-patterns/parallel/dynamic',
            'design-patterns/parallel/await',
            'design-patterns/parallel/first-win',
            'design-patterns/parallel/critical-section',
          ],
        },
        {
          type: 'category',
          label: 'SubFlows',
          items: [
            'design-patterns/subflows/basic',
            'design-patterns/subflows/wait-for-half',
            'design-patterns/subflows/long-lived-parent',
            'design-patterns/subflows/short-lived-parent',
            'design-patterns/subflows/partitioning',
            'design-patterns/subflows/back-pressure',
            'design-patterns/subflows/cancel-case',
            'design-patterns/subflows/child-flows-with-business-identity',
          ],
        },
        {
          type: 'category',
          label: 'Durable Timer',
          items: [
            'design-patterns/durable-timer/cron',
            'design-patterns/durable-timer/reminder',
            'design-patterns/durable-timer/polling-with-wait-for-timer',
            'design-patterns/durable-timer/polling-with-long-running-step-heartbeat',
          ],
        },
        {
          type: 'category',
          label: 'External Interaction',
          items: [
            'design-patterns/external-interaction/decision-with-deadline',
            'design-patterns/external-interaction/idle-timer',
            'design-patterns/external-interaction/idle-timer-with-resolution',
            'design-patterns/external-interaction/control-long-running-work',
          ],
        },
        {
          type: 'category',
          label: 'Responsive Update',
          items: [
            'design-patterns/responsive-update/step-completion',
            'design-patterns/responsive-update/attribute-match',
            'design-patterns/responsive-update/stream',
          ],
        },
        {
          type: 'category',
          label: 'Drain Channels',
          items: [
            'design-patterns/drain-internal-channels',
            'design-patterns/draining-channel-for-external-publishing',
          ],
        },
        {
          type: 'category',
          label: 'Data Storage',
          items: [
            'design-patterns/data-storage/entity-flow',
            'design-patterns/data-storage/entity-flow-attribute-sync',
            'design-patterns/data-storage/sequentially-chunked-attribute-map',
            'design-patterns/data-storage/hash-partitioned-attribute-map',
          ],
        },
        {
          type: 'category',
          label: 'Failure Handling',
          items: [
            'design-patterns/failure-handling/execute-failure-recovery',
            'design-patterns/failure-handling/fail-fast-on-permanent-errors',
            'design-patterns/failure-handling/manual-recovery',
            'design-patterns/failure-handling/graceful-timeout',
            'design-patterns/failure-handling/wait-for-failure-recovery',
          ],
        },
      ],
    },
    {
      type: 'category',
      label: 'Examples',
      customProps: {section: 'product-examples'},
      items: [
        'use-cases/index',
        'use-cases/signup-review-agent',
        'use-cases/release-watch-agent',
        'use-cases/order-support-agent',
        'use-cases/order-processing',
        'use-cases/subscription',
        'use-cases/user-onboarding-process',
        'use-cases/money-transfer',
        'use-cases/job-seeker-engagement',
        'use-cases/deal-dsl',
        'use-cases/microservice-orchestration',
        'use-cases/job-post',
        'use-cases/customer-refund',
      ],
    },
    {
      type: 'category',
      label: 'Production operations',
      customProps: {section: 'components'},
      items: [
        'components/index',
        {
          type: 'category',
          label: 'Build your service',
          items: ['components/run-locally', 'components/application', 'components/your-database'],
        },
        {
          type: 'category',
          label: 'Run in production',
          // Dex Cloud and Managed Dex App each end with Next to the following page, so keep this order.
          items: [
            'components/dex-cloud',
            'components/managed-dex-app',
            'components/production',
            'concepts/change-flow-code',
            'components/operate-and-debug',
            'concepts/failover-and-deploys',
          ],
        },
        {
          type: 'category',
          label: 'Components',
          items: ['components/server', 'components/cli', 'components/web'],
        },
      ],
    },
    {
      type: 'category',
      label: 'Evaluate Dex',
      customProps: {section: 'correctness'},
      items: [
        'intro/evaluate',
        {
          type: 'category',
          label: 'Dex vs. Temporal',
          items: [
            'intro/compared-to-temporal',
            'intro/compared-to-temporal-performance',
            'intro/compared-to-temporal-operations',
            'intro/compared-to-temporal-features',
            'intro/compared-to-temporal-shared-features',
            'intro/compared-to-temporal-programming-model',
          ],
        },
        'intro/performance',
        'intro/limits',
        {
          type: 'category',
          label: 'Correctness and Expressiveness',
          items: [
            'correctness-and-expressiveness/index',
            'concepts/step/advanced-guarantees',
            'correctness-and-expressiveness/expressiveness-proof',
            'correctness-and-expressiveness/failure-transparency-proof',
            'correctness-and-expressiveness/workflow-patterns',
          ],
        },
      ],
    },
    {
      type: 'category',
      label: 'Developer Reference',
      customProps: {section: 'reference'},
      items: [
        'reference/index',
        // Each entry expands into that component's own versioned sidebar. See plugins/shared-docs-sidebar.
        ...referenceComponents.map(({component, label}) => ({
          type: 'link' as const,
          label,
          href: `/reference/${component}/`,
          customProps: {referenceComponent: component},
        })),
        {
          type: 'category',
          label: 'Dex skills',
          items: [
            'reference/dex-skills',
            'build-with-ai/agent-skills/dex-app-builder',
            'build-with-ai/agent-skills/dex-sdk',
            'build-with-ai/agent-skills/dex-connector-contributor',
          ],
        },
      ],
    },
    {type: 'doc', id: 'glossary', customProps: {section: 'glossary'}},
  ],
};

export default sidebars;
