// Routes for Settings → Guarded projects.
//
// The list and the diff need a normal session. The two approvals need the
// elevated session (the admin password again). No answer holds a secret value:
// the diff is masked, and the approval answer gives names and the revision only.
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function projectName(req) {
  const name = String(req.params.project || '');
  if (!SAFE_NAME.test(name)) throw Error('Invalid project name');
  return name;
}

// Describes one approval for the log and ntfy. No values.
export function approvalLine(result) {
  const revision = result.type === 'release' ? ` revision=${String(result.revision).slice(0, 12)}` : '';
  return `guarded approval: project=${result.project} type=${result.type}${revision}`;
}

// Maps the form fields to the approval input. Only known fields, with types
// checked; a missing check box counts as not ticked.
export function approvalInput(body = {}) {
  const text = (v) => (typeof v === 'string' ? v.trim() : '');
  return {
    revision: text(body.revision),
    origin: text(body.origin),
    ciRun: text(body.ciRun),
    compatible: body.compatible === true,
    latest: body.latest === true,
  };
}

export function registerGuardedRoutes(
  app,
  { requireAuth, requireElevated, overview, diff, accept, approve, notify = async () => {} },
) {
  app.get('/api/guarded', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await overview());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/guarded/:project/diff', requireAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await diff(projectName(req)));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  const approval = (work) => async (req, res) => {
    let result;
    try {
      result = await work(projectName(req), req.body || {});
    } catch (err) {
      return res.status(409).json({ error: err.message });
    }
    const line = approvalLine(result);
    console.log(line);
    try {
      await notify(result, line);
    } catch (err) {
      console.error(`guarded approval notification failed: ${err.message}`);
    }
    return res.json(result);
  };

  app.post('/api/guarded/:project/accept', requireElevated, approval((name) => accept(name)));

  app.post(
    '/api/guarded/:project/approve',
    requireElevated,
    approval((name, body) => approve(name, approvalInput(body))),
  );
}
