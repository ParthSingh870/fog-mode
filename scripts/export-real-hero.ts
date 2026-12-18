import { exportRealHeroBundle } from '../backend/services/heroExporter';

function main(): void {
  const { summary } = exportRealHeroBundle({
    writeFile: true,
  });
  console.log(JSON.stringify(summary, null, 2));
}

try {
  main();
} catch (err) {
  console.error(
    'Real hero export failed:',
    err instanceof Error ? err.message : String(err)
  );
  process.exit(1);
}
