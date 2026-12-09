import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const require = createRequire(import.meta.url);
const schemaModulePath = path.join(rootDir, 'dist', 'core', 'config', 'schema.js');

if (!fs.existsSync(schemaModulePath)) {
  console.error('Compiled schema module not found. Run "npm run build" first.');
  process.exit(1);
}

const { generateK6ctlJsonSchema } = require(schemaModulePath);
const jsonSchema = generateK6ctlJsonSchema();

const outputDir = path.join(rootDir, 'schemas');
const outputPath = path.join(outputDir, 'k6ctl.schema.json');

fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(jsonSchema, null, 2)}\n`, 'utf8');

console.log(`Generated ${path.relative(rootDir, outputPath)}`);
