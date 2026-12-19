import { createApiHandler } from '../../backend/handlers/api';
import { createInMemoryRepos } from '../../backend/repositories/inMemoryRepo';
import { ScenarioProvider } from '../../backend/services/snapshotProviders';
import { createDemoScenarioFrames } from '../../backend/workers/demoScenario';

// One existing frame, not a replay. Use the same clock for the cache, TTL and risk handler.
export async function createDemoHandler() {
  // The post-arrival example needs the fresh 17:21 departure, not a cached WATCH read.
  const frame = createDemoScenarioFrames().find(item => item.name === 'AT_RISK_FIRST_FRESH');
  if (!frame) throw new Error('Missing Phase 4 post-arrival demo frame.');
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
