import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Journal {
  entries: { idx: number; when: number; tag: string }[];
}

// Drizzle runs only the migrations dated after the newest one a database
// already has. One dated earlier is skipped, and the migrate step still
// succeeds. Merging two branches that both added migrations can cause this:
// give the ones that come second a new number and a later `when`.
describe('migrations journal', () => {
  const { entries } = JSON.parse(
    readFileSync(
      join(__dirname, '../../migrations/meta/_journal.json'),
      'utf8',
    ),
  ) as Journal;

  it('dates every migration later than the one before it', () => {
    const outOfOrder = entries
      .filter((entry, i) => i > 0 && entry.when <= entries[i - 1].when)
      .map((entry) => entry.tag);

    expect(outOfOrder).toEqual([]);
  });
});
