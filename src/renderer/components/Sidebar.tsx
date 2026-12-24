import { useRef, useState } from 'react';
import { Bot, Camera, ChevronDown, ChevronRight, Database, ExternalLink, Eye, FileCode, History, Key, Layers, MoreHorizontal, Plus, Table2 } from 'lucide-react';
import type { Environment, Project, SavedScript } from '@shared/model';
import { lastRunText, sortByRecency } from '@shared/scripts';
import { shortcutText } from '@shared/shortcuts';
import type { SchemaTable, SchemaTree } from '@shared/results';
import { capabilitiesOf } from '@shared/engines';
import { getDialect } from '@shared/dialects/registry';
import {
  deleteScript,
  duplicateProject,
  duplicateScript,
  environmentHasTab,
  focusOrOpenEnvironment,
  loadDatasetColumns,
  loadSchema,
  openScript,
  openTab,
  openTableTab,
  renameProject,
  renameScript,
} from '../lib/actions';
import { databaseList, databasesInTabs, FILTER_ABOVE, filterDatabases } from '../lib/databaseList';
import { m } from '../lib/i18n';
import { setState, useStore } from '../lib/store';
import { ContextMenu, type MenuEntry } from './ui';
import logoMark from '../../../resources/logo-mark.png';

function TableNode({
  env,
  database,
  table,
  depth,
  columnsLoading,
}: {
  env: Environment;
  database: string;
  table: SchemaTable;
  depth: number;
  columnsLoading: boolean;
}) {
  const [open, setOpen] = useState(false);
  const Icon = table.type === 'view' ? Eye : Table2;
  return (
    <>
      <div
        className="tree-row"
        style={{ paddingLeft: 6 + depth * 12 }}
        onDoubleClick={() => openTableTab(env.id, database, table.name)}
        title={m().sidebar.tableTitle}
      >
        <span
          className="chev"
          role="button"
          aria-label={open ? m().sidebar.collapseColumns : m().sidebar.expandColumns}
          onClick={() => setOpen((o) => !o)}
        >
          {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </span>
        <Icon size={13} />
        <span className="label">{table.name}</span>
        {table.subtype && (
          // a small icon with the kind as its text: the sidebar is narrow and long table names need the room
          <span
            className="subtype"
            role="img"
            aria-label={m().sidebar.subtype[table.subtype]}
            title={m().sidebar.subtype[table.subtype]}
            data-testid={`subtype-${table.name}`}
          >
            {table.subtype === 'materialized-view' ? <Layers size={11} /> : table.subtype === 'external' ? <ExternalLink size={11} /> : <Camera size={11} />}
          </span>
        )}
      </div>
      {open && columnsLoading && table.columns.length === 0 && (
        <div className="tree-loading" style={{ paddingLeft: 6 + (depth + 1) * 12 + 14 }}>
          {m().sidebar.loadingColumns}
        </div>
      )}
      {open &&
        table.columns.map((c) => (
          <div key={c.name} className="tree-row" style={{ paddingLeft: 6 + (depth + 1) * 12 + 14 }}>
            <span className="label" style={{ fontFamily: 'var(--font-mono)', fontSize: 11.5 }}>
              {c.name}
            </span>
            <span className="detail" title={c.type}>
              {c.type}
              {c.key === 'PRI' ? ' · PK' : c.key === 'UNI' ? ' · UQ' : ''}
            </span>
          </div>
        ))}
    </>
  );
}

function DatabaseNode({ env, db, depth }: { env: Environment; db: { name: string; tables: SchemaTable[] }; depth: number }) {
  const [open, setOpen] = useState(false);
  // engines that read columns per dataset do it when the dataset is opened
  const lazy = !!capabilitiesOf(env.engine).lazyColumns;
  const columns = useStore((s) => s.schemas[env.id]?.datasets?.[db.name]);
  const toggle = (): void => {
    if (!open && lazy) void loadDatasetColumns(env.id, db.name);
    setOpen((o) => !o);
  };
  return (
    <>
      <div
        className="tree-row"
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={toggle}
        data-testid={`database-${db.name}`}
        aria-busy={lazy && columns?.status === 'loading' ? true : undefined}
      >
        <span className="chev">{open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}</span>
        <Database size={13} />
        <span className="label">{db.name}</span>
        {lazy && columns?.status === 'loading' && (
          <span className="detail" data-testid={`database-loading-${db.name}`}>
            {m().sidebar.loadingDatasetColumns}
          </span>
        )}
      </div>
      {open &&
        db.tables.map((t) => (
          <TableNode key={t.name} env={env} database={db.name} table={t} depth={depth + 1} columnsLoading={lazy && (!columns || columns.status === 'loading')} />
        ))}
      {open && lazy && columns?.status === 'error' && (
        <div className="tree-error" style={{ paddingLeft: 6 + (depth + 1) * 12 }}>
          {columns.error}
        </div>
      )}
      {open && db.tables.length === 0 && <div className="tree-loading">{m().sidebar.noTables}</div>}
    </>
  );
}

/**
 * The databases of an expanded environment: the default one and the ones with an open tab, then the rest behind a group
 * that starts closed (not kept). Without a default database there is nothing to pick by, so all of them are listed.
 */
function Databases({ env, databases }: { env: Environment; databases: SchemaTree['databases'] }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  // as text: a selector must give the same value while nothing changed (the tabs change on every keystroke)
  const inTabs = useStore((s) => JSON.stringify(databasesInTabs(s.tabs, s.sessions, env.id)));
  const { shown, others } = databaseList(databases, env.defaultDatabase, JSON.parse(inTabs) as string[]);
  const text = m().sidebar;
  const term = getDialect(env.engine).databaseTerm;
  const long = others ?? shown;
  const filterable = long.length > FILTER_ABOVE;
  const found = filterable ? filterDatabases(long, query) : long;
  const depth = others ? 3 : 2;
  const filter = filterable && (
    <div key="filter:" className="tree-filter" style={{ paddingLeft: 6 + depth * 12 }}>
      <input
        className="input"
        type="search"
        placeholder={text.filterDatabases[term]}
        aria-label={text.filterDatabasesIn[term]({ name: env.name })}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && setQuery('')}
        data-testid={`databases-filter-${env.name}`}
      />
    </div>
  );
  const none = found.length === 0 && (
    <div key="none:" className="tree-loading" style={{ paddingLeft: 6 + depth * 12 + 14 }}>
      {text.noDatabaseFound[term]}
    </div>
  );
  const node = (db: SchemaTree['databases'][number], at: number) => <DatabaseNode key={`db:${db.name}`} env={env} db={db} depth={at} />;
  if (!others) return <>{[filter, ...found.map((db) => node(db, 2)), none]}</>;
  const toggle = (): void => setOpen((o) => !o);
  // one flat list: a database that moves between the two parts keeps its row (and stays open)
  return (
    <>
      {[
        ...shown.map((db) => node(db, 2)),
        others.length > 0 && (
          <div
            key="others:"
            className="tree-row"
            style={{ paddingLeft: 6 + 2 * 12 }}
            role="button"
            tabIndex={0}
            aria-expanded={open}
            onClick={toggle}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' && e.key !== ' ') return;
              e.preventDefault();
              toggle();
            }}
            data-testid={`databases-others-${env.name}`}
          >
            <span className="chev">{open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}</span>
            <span className="label">{text.otherDatabases[term]({ count: others.length })}</span>
          </div>
        ),
        ...(open && others.length > 0 ? [filter, ...found.map((db) => node(db, 3)), none] : []),
      ]}
    </>
  );
}

function ScriptNode({ env, script }: { env: Environment; script: SavedScript }) {
  const environments = useStore((s) => s.catalog.environments);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const others = environments.filter((e) => e.projectId === script.projectId && e.id !== env.id);
  const text = m().sidebar;
  const items: MenuEntry[] = [
    { label: text.openScript, onSelect: () => openScript(script.id, env.id) },
    ...(others.length > 0
      ? [
          {
            label: text.openScriptIn,
            children: others.map((e) => ({ label: e.name, onSelect: () => openScript(script.id, e.id) })),
          },
        ]
      : []),
    { label: text.renameScript, onSelect: () => renameScript(script.id), separatorBefore: true },
    { label: text.duplicateScript, onSelect: () => void duplicateScript(script.id) },
    { label: text.deleteScript, onSelect: () => deleteScript(script.id) },
  ];
  return (
    <>
      <div
        className="tree-row script"
        style={{ paddingLeft: 6 + 3 * 12 + 14 }}
        onClick={() => openScript(script.id, env.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        title={lastRunText(script, environments, Date.now())}
        data-testid={`script-${script.name}`}
      >
        <span className="label">{script.name}</span>
        {script.createdBy === 'agent' && <span className="tag-agent">{text.agentTag}</span>}
        <button
          className="icon-btn row-action"
          aria-label={text.scriptMenu({ name: script.name })}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setMenu({ x: rect.left, y: rect.bottom + 2 });
          }}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />}
    </>
  );
}

function ScriptsGroup({ env }: { env: Environment }) {
  const all = useStore((s) => s.scripts);
  const scripts = sortByRecency(all.filter((sc) => sc.projectId === env.projectId));
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <div
        className="tree-row"
        style={{ paddingLeft: 6 + 2 * 12 }}
        data-testid={`scripts-${env.name}`}
        onClick={() => setOpen((o) => !o)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <span className="chev">{open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}</span>
        <FileCode size={13} />
        <span className="label">{m().sidebar.scripts}</span>
        <span className="detail" data-testid={`scripts-count-${env.name}`}>
          {scripts.length}
        </span>
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={[{ label: m().sidebar.newScript, onSelect: () => openTab(env.id) }]}
          onClose={() => setMenu(null)}
        />
      )}
      {open && scripts.map((script) => <ScriptNode key={script.id} env={env} script={script} />)}
      {open && scripts.length === 0 && (
        <div className="tree-loading" style={{ paddingLeft: 6 + 3 * 12 + 14 }}>
          {m().sidebar.scriptsEmpty({ save: shortcutText('save', window.cais.platform) })}
        </div>
      )}
    </>
  );
}

function EnvNode({ env, expanded, onToggle }: { env: Environment; expanded: boolean; onToggle: () => void }) {
  const schema = useStore((s) => s.schemas[env.id]);
  const activeEnv = useStore((s) => s.tabs.find((t) => t.id === s.activeTabId)?.environmentId);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  // whether the environment had a tab before the first click of this gesture: a double click opens
  // another tab only when one already existed
  const hadTab = useRef(false);

  const text = m().sidebar;
  const term = getDialect(env.engine).databaseTerm;
  const items: MenuEntry[] = [
    { label: text.newTab, onSelect: () => openTab(env.id) },
    { label: text.editEnvironment, onSelect: () => setState({ registry: { section: 'environments', editId: env.id } }) },
    {
      label: text.duplicateEnvironment,
      onSelect: () => setState({ registry: { section: 'environments', editId: 'new', duplicateOf: env.id } }),
    },
    { label: text.refreshSchema, onSelect: () => void loadSchema(env.id, true) },
  ];

  return (
    <>
      <div
        className={`tree-row ${activeEnv === env.id ? 'active' : ''}`}
        style={{ paddingLeft: 6 + 12 }}
        onClick={(e) => {
          // the second click of a double click is handled by onDoubleClick
          if (e.detail > 1) return;
          hadTab.current = environmentHasTab(env.id);
          focusOrOpenEnvironment(env.id);
          if (!expanded) onToggle();
        }}
        onDoubleClick={() => {
          // another tab, only if one existed before the gesture: the first click may have just created it
          if (hadTab.current) openTab(env.id);
        }}
        title={text.envTitle}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        data-testid={`env-${env.name}`}
      >
        <span
          className="chev"
          role="button"
          aria-label={expanded ? text.collapseDatabases[term] : text.expandDatabases[term]}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
            if (!expanded) void loadSchema(env.id);
          }}
        >
          {expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </span>
        <span className={`dot ${env.production ? 'prod' : ''}`} />
        <span className="label">{env.name}</span>
        <button
          className="icon-btn row-action"
          aria-label={text.environmentMenu({ name: env.name })}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setMenu({ x: rect.left, y: rect.bottom + 2 });
          }}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />}
      {expanded && <ScriptsGroup env={env} />}
      {expanded && schema?.status === 'loading' && !schema.tree && <div className="tree-loading">{text.loadingSchema}</div>}
      {expanded && schema?.status === 'error' && <div className="tree-error">{schema.error}</div>}
      {expanded && schema?.tree && <Databases env={env} databases={schema.tree.databases} />}
    </>
  );
}

function ProjectNode({ project, envs }: { project: Project; envs: Environment[] }) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const text = m().sidebar;
  const newEnvironment = () => setState({ registry: { section: 'environments', editId: 'new', projectId: project.id } });
  const items: MenuEntry[] = [
    { label: text.newEnvironment, onSelect: newEnvironment },
    { label: text.renameProject, onSelect: () => renameProject(project.id), separatorBefore: true },
    { label: text.duplicateProject, onSelect: () => duplicateProject(project.id) },
  ];
  return (
    <>
      <div
        className="tree-row project"
        onClick={() => setOpen((o) => !o)}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
        data-testid={`project-${project.name}`}
      >
        <span className="chev">{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}</span>
        <span className="label">{project.name}</span>
        <button
          className="icon-btn row-action"
          aria-label={text.projectMenu({ name: project.name })}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            setMenu({ x: rect.left, y: rect.bottom + 2 });
          }}
        >
          <MoreHorizontal size={13} />
        </button>
        <button
          className="icon-btn row-action"
          aria-label={text.newEnvironmentIn({ name: project.name })}
          title={text.newEnvironment}
          onClick={(e) => {
            e.stopPropagation();
            newEnvironment();
          }}
        >
          <Plus size={13} />
        </button>
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={items} onClose={() => setMenu(null)} />}
      {open &&
        envs.map((env) => (
          <EnvNode
            key={env.id}
            env={env}
            expanded={expanded.has(env.id)}
            onToggle={() =>
              setExpanded((prev) => {
                const next = new Set(prev);
                if (next.has(env.id)) next.delete(env.id);
                else next.add(env.id);
                return next;
              })
            }
          />
        ))}
    </>
  );
}

export function Sidebar() {
  const projects = useStore((s) => s.catalog.projects);
  const environments = useStore((s) => s.catalog.environments);
  const waiting = useStore((s) => s.agents.pending.length + s.agents.awaitingCommit.length);
  const text = m().sidebar;
  return (
    <nav className="sidebar" aria-label={text.navLabel}>
      <div className="sidebar-head drag">
        <span className="sidebar-brand">
          <img className="brand-mark" src={logoMark} alt="" aria-hidden="true" draggable={false} />
          <span className="no-drag">{text.projects}</span>
        </span>
        <button
          className="icon-btn no-drag"
          aria-label={text.registerLabel}
          title={text.registerTitle}
          onClick={() => setState({ registry: { section: 'environments', editId: 'new' } })}
        >
          <Plus size={14} />
        </button>
      </div>
      <div className="tree">
        {[...projects]
          .sort((a, b) => a.order - b.order)
          .map((p) => (
            <ProjectNode key={p.id} project={p} envs={environments.filter((e) => e.projectId === p.id)} />
          ))}
        {projects.length === 0 && <div className="tree-loading" style={{ paddingLeft: 6 }}>{text.noProjects}</div>}
      </div>
      <div className="sidebar-foot">
        <div
          className="tree-row"
          role="button"
          tabIndex={0}
          onClick={() => setState({ registry: { section: 'credentials' } })}
          onKeyDown={(e) => e.key === 'Enter' && setState({ registry: { section: 'credentials' } })}
        >
          <Key size={13} />
          <span className="label">{text.credentials}</span>
        </div>
        <div
          className="tree-row"
          role="button"
          tabIndex={0}
          data-testid="agents-entry"
          onClick={() => setState({ agentPanel: true })}
          onKeyDown={(e) => e.key === 'Enter' && setState({ agentPanel: true })}
        >
          <Bot size={13} />
          <span className="label">{text.agents}</span>
          {waiting > 0 && <span className="count-pill">{waiting}</span>}
        </div>
        <div
          className="tree-row"
          role="button"
          tabIndex={0}
          data-testid="trail-entry"
          onClick={() => setState({ trailPanel: true })}
          onKeyDown={(e) => e.key === 'Enter' && setState({ trailPanel: true })}
        >
          <History size={13} />
          <span className="label">{text.trail}</span>
        </div>
      </div>
    </nav>
  );
}
