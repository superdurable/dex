import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

const sidebars: SidebarsConfig = {
  reference: [
    {type: 'link', label: '← Developer Reference', href: '/reference/'},
    'index',
    'install',
    'changelog',
    {
      type: 'category',
      label: 'Dex Agents CLI',
      link: {type: 'doc', id: 'cli'},
      items: ['cli-first-run', 'cli-configuration', 'cli-chat', 'cli-tools', 'cli-payload-encryption'],
    },
    {
      type: 'category',
      label: 'Agent SDK adapters',
      link: {type: 'doc', id: 'frameworks'},
      items: ['dex-agent-framework', 'agent-design-notes'],
    },
    {
      type: 'category',
      label: 'Sessions',
      link: {type: 'doc', id: 'sessions'},
      items: ['approvals', 'failures', 'session-limits', 'spend-limits', 'workers', 'upgrades'],
    },
    {
      type: 'category',
      label: 'Connectors',
      link: {type: 'doc', id: 'connectors'},
      items: ['connector-tools', 'connector-triggers', 'credentials'],
    },
    {
      type: 'category',
      label: 'Observability',
      link: {type: 'doc', id: 'observability'},
      items: ['event-stream', 'tracing', 'dex-web'],
    },
  ],
};

export default sidebars;
