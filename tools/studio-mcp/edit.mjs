import { readFileSync } from 'node:fs';
import { EditEngine } from '../../src/twobecomeone/studio_static/js/arrangement/edit-api.js';

const { project, commands } = JSON.parse(readFileSync(0, 'utf8'));
const engine = new EditEngine({ project });
const proposal = engine.propose({ name: 'batch', args: { commands } });
if (proposal.status !== 'pending') throw Error(JSON.stringify(proposal.errors));
// This engine only ever holds a private draft.
engine.run(proposal.command);
process.stdout.write(JSON.stringify(engine.snapshot()));
