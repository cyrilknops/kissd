// Run only after verifying the main CI run and backward-compatible database behavior.
// The Settings page (Guarded projects) uses the same approval function, so both
// paths do the same checks and write the same policy.
import { projects, guardedRunner } from '../src/compose.js';
import { approveLoadout, helperInput } from '../src/guarded-approval.js';

const { project: name, input } = helperInput(process.argv.slice(2));
const project = (await projects()).find((p) => p.project === name);
if (!project) throw Error('Choose an existing Loadout compose project with one compose file');
const context = await guardedRunner(project);
let approved;
try {
  approved = await approveLoadout(project, input, context);
} catch (err) {
  throw Error(context.mask(err.message));
}
console.log(
  JSON.stringify({
    approved: true,
    project: approved.project,
    revision: approved.revision,
    services: approved.services,
    databaseExcluded: approved.database,
    ciRun: approved.ciRun,
    tracksLatest: approved.tracksLatest,
  }),
);
