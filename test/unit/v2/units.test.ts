import { describe, expect, test } from '@jest/globals';
import { ValidationError } from '../../../src/core/errors';
import {
  formatBytesToK8sMemory,
  formatDuration,
  formatMillisToK8sCpu,
  MAX_RUN_NAME_LENGTH,
  parseDurationToSeconds,
  parseK8sCpuToMillis,
  parseK8sMemoryToBytes,
  sanitizeK8sLabel,
  sanitizeRunName,
  validateRunName,
} from '../../../src/core/units';

describe('units & sanitization', () => {
  describe('parseDurationToSeconds', () => {
    test('parses numbers and standard duration strings', () => {
      expect(parseDurationToSeconds(0)).toBe(0);
      expect(parseDurationToSeconds(45)).toBe(45);
      expect(parseDurationToSeconds(1.5)).toBe(1.5);
      expect(parseDurationToSeconds('500ms')).toBe(0.5);
      expect(parseDurationToSeconds('30s')).toBe(30);
      expect(parseDurationToSeconds('1.5s')).toBe(1.5);
      expect(parseDurationToSeconds('1m30s')).toBe(90);
      expect(parseDurationToSeconds('2h15m')).toBe(8100);
      expect(parseDurationToSeconds('1h1m5s')).toBe(3665);
      expect(parseDurationToSeconds('1d')).toBe(86400);
      expect(parseDurationToSeconds('60')).toBe(60);
    });

    test('throws ValidationError for negative or malformed durations', () => {
      expect(() => parseDurationToSeconds(-1)).toThrow(ValidationError);
      expect(() => parseDurationToSeconds(Number.NaN)).toThrow(ValidationError);
      expect(() => parseDurationToSeconds(Number.POSITIVE_INFINITY)).toThrow(ValidationError);
      expect(() => parseDurationToSeconds('')).toThrow(ValidationError);
      expect(() => parseDurationToSeconds('   ')).toThrow(ValidationError);
      expect(() => parseDurationToSeconds('-5s')).toThrow(ValidationError);
      expect(() => parseDurationToSeconds('10x')).toThrow(ValidationError);
      expect(() => parseDurationToSeconds('1m30')).toThrow(ValidationError);
      expect(() => parseDurationToSeconds('abc')).toThrow(ValidationError);
    });
  });

  describe('formatDuration', () => {
    test('formats sub-second, seconds, minutes, and hours cleanly', () => {
      expect(formatDuration(0)).toBe('0s');
      expect(formatDuration(0.35)).toBe('350ms');
      expect(formatDuration(0.5)).toBe('500ms');
      expect(formatDuration(1.2)).toBe('1.2s');
      expect(formatDuration(30)).toBe('30s');
      expect(formatDuration(60)).toBe('1m');
      expect(formatDuration(75)).toBe('1m15s');
      expect(formatDuration(3600)).toBe('1h');
      expect(formatDuration(3605)).toBe('1h5s');
      expect(formatDuration(3665)).toBe('1h1m5s');
    });

    test('throws ValidationError on negative or non-finite values', () => {
      expect(() => formatDuration(-1)).toThrow(ValidationError);
      expect(() => formatDuration(Number.NaN)).toThrow(ValidationError);
    });
  });

  describe('Kubernetes CPU parsing and formatting', () => {
    test('parseK8sCpuToMillis supports cores, millicores, microcores, and nanocores', () => {
      expect(parseK8sCpuToMillis(0)).toBe(0);
      expect(parseK8sCpuToMillis(1)).toBe(1000);
      expect(parseK8sCpuToMillis(1.5)).toBe(1500);
      expect(parseK8sCpuToMillis('500m')).toBe(500);
      expect(parseK8sCpuToMillis('1')).toBe(1000);
      expect(parseK8sCpuToMillis('1.5')).toBe(1500);
      expect(parseK8sCpuToMillis('250u')).toBe(0.25);
      expect(parseK8sCpuToMillis('250000u')).toBe(250);
      expect(parseK8sCpuToMillis('250000n')).toBe(0.25);
      expect(parseK8sCpuToMillis('500000000n')).toBe(500);
    });

    test('parseK8sCpuToMillis rejects invalid inputs', () => {
      expect(() => parseK8sCpuToMillis(-1)).toThrow(ValidationError);
      expect(() => parseK8sCpuToMillis('')).toThrow(ValidationError);
      expect(() => parseK8sCpuToMillis('500Mi')).toThrow(ValidationError);
      expect(() => parseK8sCpuToMillis('-500m')).toThrow(ValidationError);
    });

    test('formatMillisToK8sCpu formats whole cores and millicores', () => {
      expect(formatMillisToK8sCpu(0)).toBe('0');
      expect(formatMillisToK8sCpu(500)).toBe('500m');
      expect(formatMillisToK8sCpu(1000)).toBe('1');
      expect(formatMillisToK8sCpu(2000)).toBe('2');
      expect(formatMillisToK8sCpu(1500)).toBe('1500m');
      expect(() => formatMillisToK8sCpu(-10)).toThrow(ValidationError);
    });
  });

  describe('Kubernetes memory parsing and formatting', () => {
    test('parseK8sMemoryToBytes parses binary, decimal, and raw bytes', () => {
      expect(parseK8sMemoryToBytes(0)).toBe(0);
      expect(parseK8sMemoryToBytes(1024)).toBe(1024);
      expect(parseK8sMemoryToBytes('1024')).toBe(1024);
      expect(parseK8sMemoryToBytes('1Ki')).toBe(1024);
      expect(parseK8sMemoryToBytes('128Mi')).toBe(128 * 1024 ** 2);
      expect(parseK8sMemoryToBytes('2Gi')).toBe(2 * 1024 ** 3);
      expect(parseK8sMemoryToBytes('1Ti')).toBe(1024 ** 4);
      expect(parseK8sMemoryToBytes('500K')).toBe(500_000);
      expect(parseK8sMemoryToBytes('500M')).toBe(500_000_000);
      expect(parseK8sMemoryToBytes('1G')).toBe(1_000_000_000);
      expect(parseK8sMemoryToBytes('1T')).toBe(1_000_000_000_000);
      expect(parseK8sMemoryToBytes('1.5Gi')).toBe(Math.round(1.5 * 1024 ** 3));
    });

    test('parseK8sMemoryToBytes rejects invalid quantities', () => {
      expect(() => parseK8sMemoryToBytes(-1)).toThrow(ValidationError);
      expect(() => parseK8sMemoryToBytes('')).toThrow(ValidationError);
      expect(() => parseK8sMemoryToBytes('500mb')).toThrow(ValidationError);
      expect(() => parseK8sMemoryToBytes('invalid')).toThrow(ValidationError);
    });

    test('formatBytesToK8sMemory produces K8s-readable Mi/Gi/Ki quantities', () => {
      expect(formatBytesToK8sMemory(0)).toBe('0');
      expect(formatBytesToK8sMemory(512)).toBe('512');
      expect(formatBytesToK8sMemory(512 * 1024)).toBe('512Ki');
      expect(formatBytesToK8sMemory(128 * 1024 ** 2)).toBe('128Mi');
      expect(formatBytesToK8sMemory(1024 ** 3)).toBe('1Gi');
      expect(formatBytesToK8sMemory(2 * 1024 ** 3)).toBe('2Gi');
      expect(formatBytesToK8sMemory(1.5 * 1024 ** 3)).toBe('1536Mi');
      expect(() => formatBytesToK8sMemory(-5)).toThrow(ValidationError);
    });
  });

  describe('sanitizeK8sLabel', () => {
    const LABEL_REGEX = /^[a-z0-9](?:[-a-z0-9_.]*[a-z0-9])?$/;

    test('strips accents, lowercases, replaces invalid chars, and enforces maxLen', () => {
      expect(sanitizeK8sLabel('Germán Pérez')).toBe('german-perez');
      expect(sanitizeK8sLabel('user@company.com')).toBe('user-company.com');
      expect(sanitizeK8sLabel('---Hello_World.v1---')).toBe('hello_world.v1');
      expect(sanitizeK8sLabel('@@@')).toBe('unknown');

      const longLabel = sanitizeK8sLabel('a'.repeat(50) + '-' + 'b'.repeat(50));
      expect(longLabel.length).toBeLessThanOrEqual(63);
      expect(LABEL_REGEX.test(longLabel)).toBe(true);

      const truncatedOnDash = sanitizeK8sLabel('abc---def', 4);
      expect(truncatedOnDash).toBe('abc');
      expect(LABEL_REGEX.test(truncatedOnDash)).toBe(true);
      expect(sanitizeK8sLabel('abc---def', 5)).toBe('abc-d');
    });
  });

  describe('sanitizeRunName & validateRunName (B11 <= 45 chars)', () => {
    test('MAX_RUN_NAME_LENGTH is 45', () => {
      expect(MAX_RUN_NAME_LENGTH).toBe(45);
    });

    test('generates valid DNS-1123 run names <= 45 chars with suffix', () => {
      const withExplicitSuffix = sanitizeRunName('checkout.js', 'a1b2');
      expect(withExplicitSuffix).toBe('checkout-a1b2');
      expect(validateRunName(withExplicitSuffix).valid).toBe(true);

      const withRandomSuffix = sanitizeRunName('My_Cool Script ÁÉÍ.ts');
      expect(withRandomSuffix).toMatch(/^my-cool-script-aei-[0-9a-f]{4}$/);
      expect(withRandomSuffix.length).toBeLessThanOrEqual(45);
      expect(validateRunName(withRandomSuffix).valid).toBe(true);
    });

    test('truncates long script names while preserving suffix and <= 45 limit', () => {
      const longScript = 'super-long-load-test-script-for-checkout-payment-flow-v2.js';
      const runName = sanitizeRunName(longScript, 'f9e8');
      expect(runName.length).toBeLessThanOrEqual(45);
      expect(runName.endsWith('-f9e8')).toBe(true);
      expect(validateRunName(runName).valid).toBe(true);

      // Edge case where truncation lands directly on a hyphen
      const dashBoundary = sanitizeRunName('a'.repeat(39) + '-bbbbbb', '1234');
      expect(dashBoundary.length).toBeLessThanOrEqual(45);
      expect(dashBoundary.includes('--')).toBe(false);
      expect(validateRunName(dashBoundary).valid).toBe(true);
    });

    test('validateRunName rejects invalid names and names > 45 chars', () => {
      expect(validateRunName('checkout-a1b2')).toEqual({ valid: true });
      expect(validateRunName('a'.repeat(45))).toEqual({ valid: true });

      const tooLong = validateRunName('a'.repeat(46));
      expect(tooLong.valid).toBe(false);
      expect(tooLong.reason).toContain('45');

      expect(validateRunName('').valid).toBe(false);
      expect(validateRunName('UpperCase').valid).toBe(false);
      expect(validateRunName('with_underscore').valid).toBe(false);
      expect(validateRunName('with.dot').valid).toBe(false);
      expect(validateRunName('-leading-dash').valid).toBe(false);
      expect(validateRunName('trailing-dash-').valid).toBe(false);
    });
  });
});
