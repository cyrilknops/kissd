import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import Modal from './Modal';

// Settings → Guarded projects. You approve a guarded project here as a
// separate step: kissd never approves inside an update. Each approval asks for
// the admin password again (elevated session). No answer holds a secret value.

const STATUS = {
  approved: { label: 'Approved', pill: 'running' },
  changed: { label: 'Configuration changed', pill: 'restarting' },
  candidate: { label: 'Not guarded (Loadout)', pill: 'created' },
  invalid: { label: 'Policy invalid', pill: 'exited' },
  busy: { label: 'Busy', pill: 'paused' },
  error: { label: 'Cannot check', pill: 'exited' },
};

const short = (rev) => (rev ? String(rev).slice(0, 12) : '');

export function GuardedRow({ row, onReview, onAccept, onApprove }) {
  const s = STATUS[row.status] || { label: row.status, pill: 'created' };
  const hasPolicy = Boolean(row.policy);
  return (
    <tr>
      <td className="name">{row.project}</td>
      <td>
        <span className={`pill ${s.pill}`}><span className="dot" />{s.label}</span>
        {row.message && <div className="hint" style={{ marginTop: 4 }}>{row.message}</div>}
      </td>
      <td className="dim">
        {hasPolicy ? (
          <>
            <code>{short(row.policy.approvedRevision)}</code>
            {row.policy.tracksLatest && ' · tracks latest'}
            {row.policy.hashVersion === 1 && ' · old hash (values count)'}
          </>
        ) : (
          '—'
        )}
      </td>
      <td>
        <div className="btn-row" style={{ margin: 0, justifyContent: 'flex-end' }}>
          {hasPolicy && ['approved', 'changed'].includes(row.status) && (
            <button className="btn" onClick={() => onReview(row)}>Review changes</button>
          )}
          {row.status === 'changed' && (
            <button className="btn primary" onClick={() => onAccept(row)}>Accept configuration</button>
          )}
          {row.loadout && ['approved', 'changed'].includes(row.status) && (
            <button className="btn" onClick={() => onApprove(row)}>Approve release</button>
          )}
          {row.status === 'candidate' && (
            <button className="btn" onClick={() => onApprove(row)}>Create policy</button>
          )}
        </div>
      </td>
    </tr>
  );
}

export function ChangeList({ diff }) {
  if (!diff) return <p className="dim">Loading changes…</p>;
  if (!diff.available)
    return <p className="dim">No snapshot. The diff is not available for this approval.</p>;
  if (!diff.changes.length) return <p className="dim">No changes since the last approval.</p>;
  return (
    <div className="table-wrap" style={{ border: 0, maxHeight: 320, overflow: 'auto' }}>
      <table style={{ minWidth: 0 }}>
        <tbody>
          {diff.changes.map((c) => (
            <tr key={c.path + c.kind}>
              <td><code>{c.path}</code></td>
              <td className="dim">
                {c.kind === 'changed' ? `changed: ${String(c.from)} → ${String(c.to)}` : c.kind}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {diff.truncated && <p className="hint">Only the first 500 changes are shown.</p>}
    </div>
  );
}

function PasswordField({ value, onChange }) {
  return (
    <div className="field">
      <label>Your password</label>
      <input type="password" value={value} autoComplete="current-password"
             onChange={(e) => onChange(e.target.value)} />
      <div className="hint">kissd asks for the admin password again before it writes the policy.</div>
    </div>
  );
}

function ReviewDialog({ row, accept, onClose, onDone }) {
  const [diff, setDiff] = useState(null);
  const [error, setError] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.guardedDiff(row.project).then(setDiff).catch((e) => setError(e.message));
  }, [row.project]);

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await api.elevate(password);
      await api.acceptGuarded(row.project);
      onDone(`Configuration of ${row.project} accepted.`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title={accept ? `Accept the configuration of ${row.project}?` : `Changes in ${row.project}`}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>{accept ? 'Cancel' : 'Close'}</button>
          {accept && (
            <button className="btn primary" onClick={submit} disabled={busy || !password}>
              {busy ? 'Accepting…' : 'Accept configuration'}
            </button>
          )}
        </>
      }
    >
      <p className="dim" style={{ marginTop: 0 }}>
        Changes since the last approval. Environment values and secret values are not shown.
      </p>
      {error && <div className="notice err">{error}</div>}
      <ChangeList diff={diff} />
      {accept && (
        <>
          <div className="notice warn" style={{ marginTop: 12 }}>
            Only the configuration hash changes. The approved images, revision and checks stay the same.
          </div>
          <PasswordField value={password} onChange={setPassword} />
        </>
      )}
    </Modal>
  );
}

function ApproveDialog({ row, onClose, onDone }) {
  const first = !row.policy;
  const [form, setForm] = useState({
    revision: '',
    origin: row.policy?.origin || '',
    ciRun: '',
    compatible: false,
    latest: Boolean(row.policy?.tracksLatest),
  });
  const [diff, setDiff] = useState(first ? { available: false, changes: [] } : null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (changes) => setForm({ ...form, ...changes });

  useEffect(() => {
    if (!first) api.guardedDiff(row.project).then(setDiff).catch((e) => setError(e.message));
  }, [first, row.project]);

  const ready = /^[a-f0-9]{40}$/.test(form.revision.trim()) && form.origin && form.ciRun
    && form.compatible && password;

  async function submit() {
    setBusy(true);
    setError('');
    try {
      await api.elevate(password);
      const r = await api.approveGuarded(row.project, form);
      onDone(`Release ${short(r.revision)} of ${row.project} approved.`);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <Modal
      title={first ? `Create a guarded policy for ${row.project}` : `Approve a release of ${row.project}`}
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn primary" onClick={submit} disabled={busy || !ready}>
            {busy ? 'Approving…' : first ? 'Create policy' : 'Approve release'}
          </button>
        </>
      }
    >
      {error && <div className="notice err">{error}</div>}
      <p className="dim" style={{ marginTop: 0 }}>
        Pin the application images by digest and pull them before you approve. kissd checks that
        each image has this revision label. It does not check GitHub: the CI check is your statement.
      </p>
      <div className="field">
        <label>Revision</label>
        <input type="text" value={form.revision} placeholder="40-character commit hash"
               onChange={(e) => set({ revision: e.target.value })} />
      </div>
      <div className="field">
        <label>Public origin</label>
        <input type="text" value={form.origin} placeholder="https://game.example.com"
               onChange={(e) => set({ origin: e.target.value })} />
      </div>
      <div className="field">
        <label>CI run URL</label>
        <input type="text" value={form.ciRun}
               placeholder="https://github.com/iwg-it/iwg/actions/runs/…"
               onChange={(e) => set({ ciRun: e.target.value })} />
      </div>
      <div className="field">
        <label className="check">
          <input type="checkbox" checked={form.compatible}
                 onChange={(e) => set({ compatible: e.target.checked })} />
          {' '}I checked this CI run and the database compatibility
        </label>
      </div>
      <div className="field">
        <label className="check">
          <input type="checkbox" checked={form.latest}
                 onChange={(e) => set({ latest: e.target.checked })} />
          {' '}Track latest (no approval for each later release)
        </label>
      </div>
      {!first && (
        <>
          <h4 style={{ margin: '12px 0 6px' }}>Configuration changes</h4>
          <ChangeList diff={diff} />
        </>
      )}
      <PasswordField value={password} onChange={setPassword} />
    </Modal>
  );
}

export default function GuardedProjects() {
  const [rows, setRows] = useState(null);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');
  const [dialog, setDialog] = useState(null);

  const load = useCallback(() => {
    setError('');
    api.guarded().then(setRows).catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  // A link from a stopped update opens /settings#guarded-projects.
  useEffect(() => {
    if (rows && typeof window !== 'undefined' && window.location.hash === '#guarded-projects')
      document.getElementById('guarded-projects')?.scrollIntoView({ behavior: 'smooth' });
  }, [rows]);

  const finish = (text) => {
    setDialog(null);
    setDone(text);
    load();
  };

  return (
    <div className="card" id="guarded-projects" style={{ marginTop: 16 }}>
      <h3>Guarded projects</h3>
      <p className="hint" style={{ marginTop: -4, marginBottom: 14 }}>
        A guarded update stops when the configuration differs from the approved policy. Review the
        changes and accept them here. This is a separate step: an update never approves itself.
        Each approval asks for your password, keeps the previous policy and sends an ntfy message.
      </p>
      {error && <div className="notice err">{error}</div>}
      {done && <div className="notice ok">{done}</div>}
      {!rows && !error && <p className="dim">Loading guarded projects…</p>}
      {rows && !rows.length && (
        <p className="dim" style={{ margin: 0 }}>No guarded or Loadout projects on this host.</p>
      )}
      {rows && rows.length > 0 && (
        <div className="table-wrap" style={{ border: 0 }}>
          <table style={{ minWidth: 0 }}>
            <tbody>
              {rows.map((row) => (
                <GuardedRow key={row.project} row={row}
                            onReview={(r) => setDialog({ kind: 'review', row: r })}
                            onAccept={(r) => setDialog({ kind: 'accept', row: r })}
                            onApprove={(r) => setDialog({ kind: 'approve', row: r })} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="btn-row" style={{ alignItems: 'center' }}>
        <button className="btn" onClick={load}>Refresh</button>
      </div>
      {dialog && dialog.kind !== 'approve' && (
        <ReviewDialog row={dialog.row} accept={dialog.kind === 'accept'}
                      onClose={() => setDialog(null)} onDone={finish} />
      )}
      {dialog?.kind === 'approve' && (
        <ApproveDialog row={dialog.row} onClose={() => setDialog(null)} onDone={finish} />
      )}
    </div>
  );
}
