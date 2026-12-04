import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

const sidebars: SidebarsConfig = {
  reference: [
    {type: 'link', label: '← Developer Reference', href: '/reference/'},
    'index',
    'install',
    'frameworks',
    'event-stream',
    'tracing',
    'workers',
    'session-limits',
    'approvals',
    'connector-tools',
    'connector-triggers',
    'failures',
    'spend-limits',
    'upgrades',
    'agent-design-notes',
    'credentials',
    'dex-web',
    'cli',
    'changelog',
  ],
};

export default sidebars;
