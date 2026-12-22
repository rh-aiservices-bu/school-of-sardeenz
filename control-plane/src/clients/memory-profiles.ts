import type { DatabasePool } from './database.js';

export interface MemoryProfileRow {
  id: string;
  weightsPath: string;
  runnerType: string;
  engineArgs: string[];
  tensorParallel: number;
  deviceType: string;
  deviceCount: number;
  loadedBytes: number | null;
  peakBytes: number;
  samples: number;
  measuredAt: Date;
  source: string;
}

interface MemoryProfileDbRow {
  id: string;
  weights_path: string;
  runner_type: string;
  engine_args: string[] | null;
  tensor_parallel: number;
  device_type: string;
  device_count: number;
  loaded_bytes: string | null;
  peak_bytes: string;
  samples: number;
  measured_at: Date;
  source: string;
}

function toRow(db: MemoryProfileDbRow): MemoryProfileRow {
  return {
    id: db.id,
    weightsPath: db.weights_path,
    runnerType: db.runner_type,
    engineArgs: db.engine_args ?? [],
    tensorParallel: db.tensor_parallel,
    deviceType: db.device_type,
    deviceCount: db.device_count,
    loadedBytes: db.loaded_bytes !== null ? Number(db.loaded_bytes) : null,
    peakBytes: Number(db.peak_bytes),
    samples: db.samples,
    measuredAt: db.measured_at,
    source: db.source,
  };
}

export interface MemoryProfileSample {
  weightsPath: string;
  runnerType: string;
  engineArgs: string[] | null;
  tensorParallel: number;
  deviceType: string;
  deviceCount: number;
  observedBytes: number;
  measuredAt: Date;
}

export class MemoryProfileStore {
  constructor(private readonly db: DatabasePool) {}

  async upsertSample(input: MemoryProfileSample): Promise<void> {
    const engineArgs = input.engineArgs && input.engineArgs.length > 0 ? input.engineArgs : [];
    // Coalesce "no args" to '{}' so ON CONFLICT sees one value (see blueprint constraints).
    await this.db.query(
      `INSERT INTO memory_profiles
        (weights_path, runner_type, engine_args, tensor_parallel, device_type, device_count, loaded_bytes, peak_bytes, samples, measured_at, source)
       VALUES ($1, $2, $3::text[], $4, $5, $6, $7, $8, 1, $9, 'nvml')
       ON CONFLICT (weights_path, runner_type, engine_args, tensor_parallel, device_type)
       DO UPDATE SET
         peak_bytes = GREATEST(memory_profiles.peak_bytes, EXCLUDED.peak_bytes),
         samples = memory_profiles.samples + 1,
         measured_at = EXCLUDED.measured_at,
         loaded_bytes = COALESCE(memory_profiles.loaded_bytes, EXCLUDED.loaded_bytes),
         device_count = EXCLUDED.device_count`,
      [
        input.weightsPath,
        input.runnerType,
        engineArgs,
        input.tensorParallel,
        input.deviceType,
        input.deviceCount,
        input.observedBytes,
        input.observedBytes,
        input.measuredAt,
      ],
    );
  }

  async findBest(weightsPath: string): Promise<MemoryProfileRow | null> {
    const result = await this.db.query<MemoryProfileDbRow>(
      `SELECT * FROM memory_profiles WHERE weights_path = $1 ORDER BY peak_bytes DESC, measured_at DESC LIMIT 1`,
      [weightsPath],
    );
    const row = result.rows[0];
    return row ? toRow(row) : null;
  }
}
