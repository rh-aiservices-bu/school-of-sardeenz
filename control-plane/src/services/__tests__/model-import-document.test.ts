// @vitest-environment node
import { describe, it, expect } from 'vitest';

import { ModelImportMode } from '@sardeenz/types';
import { parseModelImportDocument, type ParsedImportDocument } from '../model-import-document.js';

const LIMITS = {
  maxModels: 50,
  maxBytes: 1_000_000,
  mode: ModelImportMode.MERGE,
};

const ENTRY_YAML = `  - modelName: meta-llama/Llama-3.1-8B-Instruct
    displayName: Llama 8B
    servedModelName: meta-llama/Llama-3.1-8B-Instruct
    runnerType: vllm
    modelPath: /weights/meta-llama/Llama-3.1-8B-Instruct
    requiredMemory: 17179869184
    deviceType: CUDA
    tensorParallel: 2
    engineArgs:
      - --max-model-len=8192
    runtimeModule: vllm-0.21
    pinned: true
    allowCoLocation: true
    allowUnsafeWeights: true`;

function documentYaml(models: string, header = ''): string {
  return `kind: SardeenzModelList
version: 1
exportedAt: '2026-12-10T12:34:56.789Z'
${header}models:
${models}
`;
}

function validYaml(): string {
  return documentYaml(ENTRY_YAML);
}

function expectInvalid(
  result: ParsedImportDocument,
): asserts result is Extract<ParsedImportDocument, { ok: false }> {
  expect(result.ok).toBe(false);
}

describe('parseModelImportDocument', () => {
  it('accepts a valid YAML document', () => {
    const result = parseModelImportDocument(validYaml(), LIMITS);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({
      modelName: 'meta-llama/Llama-3.1-8B-Instruct',
      displayName: 'Llama 8B',
      runnerType: 'vllm',
      modelPath: '/weights/meta-llama/Llama-3.1-8B-Instruct',
      requiredMemory: 17179869184,
      deviceType: 'CUDA',
      tensorParallel: 2,
      engineArgs: ['--max-model-len=8192'],
      runtimeModule: 'vllm-0.21',
      pinned: true,
      allowCoLocation: true,
      allowUnsafeWeights: true,
    });
  });

  it('accepts the JSON form of the same document', () => {
    const json = JSON.stringify({
      kind: 'SardeenzModelList',
      version: 1,
      exportedAt: '2026-12-10T12:34:56.789Z',
      models: [
        {
          modelName: 'json/model',
          runnerType: 'vllm',
          modelPath: '/weights/json/model',
          requiredMemory: 1024,
        },
      ],
    });
    const result = parseModelImportDocument(json, LIMITS);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.entries[0]?.modelName).toBe('json/model');
  });

  it('ignores unknown keys and exportedAt', () => {
    const yaml = documentYaml(
      `  - modelName: x
    runnerType: vllm
    modelPath: /weights/x
    requiredMemory: 1024
    futureKnob: 7`,
      'unknownRoot: 1\n',
    );
    const result = parseModelImportDocument(yaml, LIMITS);
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).not.toHaveProperty('futureKnob');
  });

  it('rejects a wrong kind', () => {
    const result = parseModelImportDocument(
      validYaml().replace('kind: SardeenzModelList', 'kind: OtherList'),
      LIMITS,
    );
    expectInvalid(result);
    expect(result.errors[0]?.field).toBe('kind');
  });

  it('rejects a wrong version', () => {
    const result = parseModelImportDocument(
      validYaml().replace('version: 1', 'version: 2'),
      LIMITS,
    );
    expectInvalid(result);
    expect(result.errors[0]?.field).toBe('version');
  });

  it('rejects a non-array models', () => {
    const yaml = `kind: SardeenzModelList\nversion: 1\nmodels: nope\n`;
    const result = parseModelImportDocument(yaml, LIMITS);
    expectInvalid(result);
    expect(result.errors[0]?.field).toBe('models');
  });

  it('rejects an empty models array for MERGE and accepts it for REPLACE_ALL', () => {
    const yaml = `kind: SardeenzModelList\nversion: 1\nmodels: []\n`;
    const merge = parseModelImportDocument(yaml, LIMITS);
    expectInvalid(merge);
    expect(merge.errors[0]?.message).toContain('no models');

    const replaceAll = parseModelImportDocument(yaml, {
      ...LIMITS,
      mode: ModelImportMode.REPLACE_ALL,
    });
    expect(replaceAll).toEqual({ ok: true, entries: [] });
  });

  it('rejects more than maxModels', () => {
    const entry = `  - modelName: m\n    runnerType: vllm\n    modelPath: /weights/m\n    requiredMemory: 1`;
    const result = parseModelImportDocument(documentYaml([entry, entry].join('\n')), {
      ...LIMITS,
      maxModels: 1,
    });
    expectInvalid(result);
    expect(result.reason).toBe('too-many-models');
  });

  it('rejects an over-size document without parsing it', () => {
    const result = parseModelImportDocument('x'.repeat(20), { ...LIMITS, maxBytes: 10 });
    expectInvalid(result);
    expect(result.reason).toBe('too-large');
  });

  it('measures the size cap in UTF-8 bytes, not UTF-16 code units', () => {
    // Each 4-byte scalar is two UTF-16 code units: 40 units, 80 bytes.
    const raw = '😀'.repeat(20);
    expect(raw.length).toBeLessThan(60);
    expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(60);

    const result = parseModelImportDocument(raw, { ...LIMITS, maxBytes: 60 });
    expectInvalid(result);
    expect(result.reason).toBe('too-large');
  });

  it('admits a multibyte document at the byte cap', () => {
    const yaml = documentYaml(`  - modelName: m
    displayName: 🚀🚀
    runnerType: vllm
    modelPath: /weights/m
    requiredMemory: 1024`);
    const result = parseModelImportDocument(yaml, {
      ...LIMITS,
      maxBytes: Buffer.byteLength(yaml, 'utf8'),
    });
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.entries[0]?.displayName).toBe('🚀🚀');
  });

  it('rejects unparseable text', () => {
    const result = parseModelImportDocument('kind: [unclosed', LIMITS);
    expectInvalid(result);
    expect(result.reason).toBe('unparseable');
  });

  it('rejects an alias bomb', () => {
    const refs = Array.from({ length: 120 }, (_, i) => `  b${i}: *a`).join('\n');
    const yaml = `kind: SardeenzModelList\nversion: 1\nanchor: &a [1, 2, 3]\nmodels: []\n${refs}\n`;
    expectInvalid(parseModelImportDocument(yaml, LIMITS));
  });

  it('rejects duplicate YAML mapping keys', () => {
    const yaml = `kind: SardeenzModelList\nversion: 1\nmodels: []\nkind: SardeenzModelList\n`;
    const result = parseModelImportDocument(yaml, LIMITS);
    expectInvalid(result);
    expect(result.reason).toBe('unparseable');
  });

  it('collects every bad entry', () => {
    const yaml = documentYaml(
      [
        `  - modelName: "bad name"
    runnerType: vllm
    modelPath: /weights/bad
    requiredMemory: 1024`,
        `  - modelName: no-runner
    modelPath: /weights/no-runner
    requiredMemory: 1024`,
        `  - modelName: no-path
    runnerType: vllm
    requiredMemory: 1024`,
        `  - modelName: zero-memory
    runnerType: vllm
    modelPath: /weights/zero
    requiredMemory: 0`,
        `  - modelName: negative-memory
    runnerType: vllm
    modelPath: /weights/negative
    requiredMemory: -1`,
        `  - modelName: string-memory
    runnerType: vllm
    modelPath: /weights/string
    requiredMemory: "x"`,
        `  - modelName: zero-tp
    runnerType: vllm
    modelPath: /weights/tp
    requiredMemory: 1024
    tensorParallel: 0`,
        `  - modelName: long-display
    displayName: ${'x'.repeat(201)}
    runnerType: vllm
    modelPath: /weights/display
    requiredMemory: 1024`,
        `  - modelName: blank-display
    displayName: "   "
    runnerType: vllm
    modelPath: /weights/blank
    requiredMemory: 1024`,
        `  - modelName: bad-served
    servedModelName: "bad name"
    runnerType: vllm
    modelPath: /weights/served
    requiredMemory: 1024`,
        `  - modelName: bad-runtime
    runtimeModule: "bad module"
    runnerType: vllm
    modelPath: /weights/runtime
    requiredMemory: 1024`,
        `  - modelName: bad-args
    engineArgs: [1, 2]
    runnerType: vllm
    modelPath: /weights/args
    requiredMemory: 1024`,
        `  - modelName: too-many-args
    engineArgs: [${Array.from({ length: 129 }, () => '"a"').join(', ')}]
    runnerType: vllm
    modelPath: /weights/args2
    requiredMemory: 1024`,
        `  - modelName: long-arg
    engineArgs: ["${'a'.repeat(513)}"]
    runnerType: vllm
    modelPath: /weights/args3
    requiredMemory: 1024`,
        `  - modelName: array-engine-config
    engineConfig: [1]
    runnerType: vllm
    modelPath: /weights/config
    requiredMemory: 1024`,
      ].join('\n'),
    );

    const result = parseModelImportDocument(yaml, { ...LIMITS, maxModels: 50 });
    expectInvalid(result);
    const fields = result.errors.map((e) => `${e.index}:${e.field}`);
    for (const expected of [
      '0:modelName',
      '1:runnerType',
      '2:modelPath',
      '3:requiredMemory',
      '4:requiredMemory',
      '5:requiredMemory',
      '6:tensorParallel',
      '7:displayName',
      '8:displayName',
      '9:servedModelName',
      '10:runtimeModule',
      '11:engineArgs',
      '12:engineArgs',
      '13:engineArgs',
      '14:engineConfig',
    ]) {
      expect(fields).toContain(expected);
    }
  });

  it('rejects a duplicate modelName in the document', () => {
    const entry = `  - modelName: same\n    runnerType: vllm\n    modelPath: /weights/same\n    requiredMemory: 1`;
    const result = parseModelImportDocument(documentYaml([entry, entry].join('\n')), LIMITS);
    expectInvalid(result);
    expect(result.errors[0]).toMatchObject({
      index: 1,
      modelName: 'same',
      field: 'modelName',
      message: 'duplicate modelName in document',
    });
  });

  it('normalizes defaults', () => {
    const yaml = documentYaml(
      `  - modelName: defaults
    displayName: "  Trimmed  "
    runnerType: vllm
    modelPath: /weights/defaults
    requiredMemory: 1`,
    );
    const result = parseModelImportDocument(yaml, LIMITS);
    if (!result.ok) throw new Error(JSON.stringify(result));
    const entry = result.entries[0];
    expect(entry.tensorParallel).toBe(1);
    expect(entry.pinned).toBe(false);
    expect(entry.allowCoLocation).toBe(false);
    expect(entry.allowUnsafeWeights).toBe(false);
    expect(entry.allowAutoMove).toBe(true);
    expect(entry.displayName).toBe('Trimmed');
    expect(Object.keys(entry).sort()).toEqual([
      'allowAutoMove',
      'allowCoLocation',
      'allowUnsafeWeights',
      'displayName',
      'modelName',
      'modelPath',
      'pinned',
      'requiredMemory',
      'runnerType',
      'tensorParallel',
    ]);
  });

  const MINIMAL = `  - modelName: flags
    runnerType: vllm
    modelPath: /weights/flags
    requiredMemory: 1`;

  it('accepts allowAutoMove: false (#418)', () => {
    const result = parseModelImportDocument(
      documentYaml(`${MINIMAL}\n    allowAutoMove: false`),
      LIMITS,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(result.entries[0].allowAutoMove).toBe(false);
  });

  it('rejects a non-boolean allowAutoMove (#418)', () => {
    const result = parseModelImportDocument(
      documentYaml(`${MINIMAL}\n    allowAutoMove: "yes"`),
      LIMITS,
    );
    expectInvalid(result);
    expect(result.errors[0]).toMatchObject({
      field: 'allowAutoMove',
      message: 'allowAutoMove must be a boolean',
    });
  });
});
