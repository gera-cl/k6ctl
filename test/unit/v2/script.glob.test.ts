import { describe, expect, test } from '@jest/globals';
import { globToRegExp, matchesAnyGlob } from '../../../src/core/script/glob';

describe('script glob matcher', () => {
  test('matches zero or more directories with **/', () => {
    const re = globToRegExp('**/*.test.js');
    expect(re.test('smoke.test.js')).toBe(true);
    expect(re.test('tests/smoke.test.js')).toBe(true);
    expect(re.test('a/b/c/smoke.test.js')).toBe(true);
    expect(re.test('tests/smoke.test.ts')).toBe(false);
    expect(re.test('tests/smoke_test.js')).toBe(false);
    expect(re.test('tests/smoke.test.js.bak')).toBe(false);

    const nested = globToRegExp('src/**/smoke.js');
    expect(nested.test('src/smoke.js')).toBe(true);
    expect(nested.test('src/a/smoke.js')).toBe(true);
    expect(nested.test('src/a/b/smoke.js')).toBe(true);
    expect(nested.test('src2/smoke.js')).toBe(false);
    expect(nested.test('src/asmoke.js')).toBe(false);
  });

  test('matches multi-segment **, single-segment *, and single-char ?', () => {
    const doubleStar = globToRegExp('helpers/**');
    expect(doubleStar.test('helpers/a.js')).toBe(true);
    expect(doubleStar.test('helpers/sub/b.js')).toBe(true);
    expect(doubleStar.test('other/helpers/a.js')).toBe(false);

    const deepHelpers = globToRegExp('**/helpers/**');
    expect(deepHelpers.test('helpers/a.js')).toBe(true);
    expect(deepHelpers.test('src/helpers/sub/b.js')).toBe(true);
    expect(deepHelpers.test('src/myhelpers/a.js')).toBe(false);

    const singleStar = globToRegExp('*.js');
    expect(singleStar.test('smoke.js')).toBe(true);
    expect(singleStar.test('dir/smoke.js')).toBe(false);

    const qmark = globToRegExp('test?.js');
    expect(qmark.test('test1.js')).toBe(true);
    expect(qmark.test('testa.js')).toBe(true);
    expect(qmark.test('test.js')).toBe(false);
    expect(qmark.test('test12.js')).toBe(false);
    expect(qmark.test('test/.js')).toBe(false);
  });

  test('supports simple brace expansion and treats unmatched/single braces literally', () => {
    const ext = globToRegExp('**/*.{js,mjs}');
    expect(ext.test('smoke.js')).toBe(true);
    expect(ext.test('dist/smoke.mjs')).toBe(true);
    expect(ext.test('dist/smoke.ts')).toBe(false);

    const multi = globToRegExp('{src,dist}/**/*.{test,spec}.{js,ts}');
    expect(multi.test('src/smoke.test.ts')).toBe(true);
    expect(multi.test('dist/a/b/checkout.spec.js')).toBe(true);
    expect(multi.test('other/smoke.test.js')).toBe(false);

    const nested = globToRegExp('{a,{b,c}}.js');
    expect(nested.test('a.js')).toBe(true);
    expect(nested.test('b.js')).toBe(true);
    expect(nested.test('c.js')).toBe(true);
    expect(nested.test('d.js')).toBe(false);

    // No comma or unbalanced braces are escaped literally
    expect(globToRegExp('file{1}.js').test('file{1}.js')).toBe(true);
    expect(globToRegExp('file{1}.js').test('file.js')).toBe(false);
    expect(globToRegExp('file{a,b.js').test('file{a,b.js')).toBe(true);
  });

  test('normalizes Windows separators and strips leading ./', () => {
    expect(globToRegExp('./dist/**/*.js').test('dist/a/b.js')).toBe(true);
    expect(globToRegExp('dist\\**\\*.js').test('dist/a/b.js')).toBe(true);
    expect(matchesAnyGlob('.\\dist\\a\\smoke.js', ['./dist/**/*.js'])).toBe(true);
    expect(matchesAnyGlob('tests\\smoke.test.js', ['**/*.test.js'])).toBe(true);
  });

  test('escapes regex metacharacters cleanly', () => {
    const literal = 'a+b(1)[2]$^|foo.js';
    const re = globToRegExp(literal);
    expect(re.test(literal)).toBe(true);
    expect(re.test('aab12foo_js')).toBe(false);
  });

  test('matchesAnyGlob returns false for empty pattern list and true on first match', () => {
    expect(matchesAnyGlob('smoke.js', [])).toBe(false);
    expect(matchesAnyGlob('helpers/util.js', ['**/*.test.js', '**/helpers/**'])).toBe(true);
    expect(matchesAnyGlob('smoke.js', ['**/*.test.js', '**/helpers/**'])).toBe(false);
  });
});
