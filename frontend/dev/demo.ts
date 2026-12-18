import { createApiHandler } from '../../backend/handlers/api';
import { createInMemoryRepos } from '../../backend/repositories/inMemoryRepo';
import { ScenarioProvider } from '../../backend/services/snapshotProviders';
import { createDemoScenarioFrames } from '../../backend/workers/demoScenario';

// One existing frame, not a replay. Use the same clock for the cache, TTL and risk handler.
export async function createDemoHandler() {
  const frame = createDemoScenarioFrames()[2]!;
  const provider = new ScenarioProvider([frame]);
  const now = provider.currentSimulatedNowIso();
  const epoch = Math.floor(Date.parse(now) / 1000);
  const repos = createInMemoryRepos();
  for (const { trainNumber, startDate } of Object.values(frame.snapshots)) {
    const snapshot = await provider.getSnapshot(trainNumber, startDate);
    if (!snapshot || !await repos.snapshots.put(snapshot, epoch + 300, epoch)) {
      throw new Error('Unable to initialise the simulated journey.');
    }
  }
  return createApiHandler({ repos, nowIso: () => now });
}
