import { describe, it, expect } from 'vitest';
import { decodeKeywordFile, isNormalizedKeyword, keywordLinesFromFile, normalizeKeyword, parseKeywordQuery, prepareKeywords } from '../src/lib/utils/keywords';

describe('normalizeKeyword', () => {
  it.each([
    ['3 Joker Tricks', '3 joker tricks'],
    ['Big Bass Trophy Fishing', 'big bass trophy fishing'],
    ['street basket 3×3', 'street basket 3x3'],
    ['mega fortune hold ‘n win', "mega fortune hold 'n win"],
    ['Book of Ra’s Gold', "book of ra's gold"],
    ['10,000 wonders big bang', '10000 wonders big bang'],
    ['joker, fruits  claw', 'joker fruits claw'],
    ['  Gates   of Olympus\t1000 ', 'gates of olympus 1000'],
    ['ＢＩＧ ＢＡＳＳ', 'big bass'],
    ['ﬁre joker', 'fire joker'],
    ['joker 🃏 fruits ★', 'joker fruits'],
    ['rock & roll - deluxe!', 'rock & roll deluxe'],
    ['dr. jekyll (goes wild)', 'dr. jekyll goes wild'],
    ['Zażółć gęślą jaźń', 'zażółć gęślą jaźń'],
    ['1,5 mln slots, 12,34', '1 5 mln slots 12 34']
  ])('%s -> %s', (raw, expected) => {
    expect(normalizeKeyword(raw)).toBe(expected);
  });

  it('turns a line of symbols into nothing', () => {
    expect(normalizeKeyword('★ ☆ — ...')).toBe('');
  });
});

describe('prepareKeywords', () => {
  it('skips empty lines, dedupes case and spacing variants, keeps input order', () => {
    const result = prepareKeywords(['Big Bass', '', '   ', 'big  bass', 'BIG BASS ', 'Sweet Bonanza', 'big bass']);
    expect(result.lines).toBe(5);
    expect(result.keywords).toEqual(['big bass', 'sweet bonanza']);
    expect(result.duplicates).toBe(3);
    expect(result.dropped).toEqual([]);
  });

  it('drops and reports keywords over 80 characters or 10 words, and symbol-only lines', () => {
    const long = 'a'.repeat(81);
    const eighty = 'b'.repeat(80);
    const eleven = 'one two three four five six seven eight nine ten eleven';
    const ten = 'one two three four five six seven eight nine ten';
    const result = prepareKeywords([long, eighty, eleven, ten, '🎰🎰']);
    expect(result.keywords).toEqual([eighty, ten]);
    expect(result.dropped).toEqual([
      { line: long, reason: 'too_long' },
      { line: eleven, reason: 'too_many_words' },
      { line: '🎰🎰', reason: 'empty' }
    ]);
  });

  it('measures the limits after cleaning, not on the raw line', () => {
    // 11 raw tokens, but the dash disappears: 10 words remain.
    expect(prepareKeywords(['one two three four five - six seven eight nine ten']).keywords).toHaveLength(1);
    // 89 raw characters; ten symbols collapse into one space, leaving exactly 80.
    expect(prepareKeywords(['x'.repeat(39) + '!!!!!!!!!!' + 'y'.repeat(40)]).keywords).toEqual(['x'.repeat(39) + ' ' + 'y'.repeat(40)]);
  });

  it('accepts only already normalised keywords on the server side', () => {
    expect(isNormalizedKeyword('big bass')).toBe(true);
    for (const bad of ['Big Bass', 'big  bass', ' big bass', 'joker, fruits', 'a'.repeat(81), '', 42, null]) {
      expect(isNormalizedKeyword(bad)).toBe(false);
    }
  });
});

describe('keywordLinesFromFile', () => {
  it('reads a .txt file line by line, dropping a BOM', () => {
    expect(keywordLinesFromFile('list.txt', '﻿3 Joker Tricks\r\njoker, fruits  claw\n')).toEqual(['3 Joker Tricks', 'joker, fruits  claw', '']);
  });

  it('takes the first CSV column, honours quotes and skips a header cell', () => {
    const csv = 'keyword,volume\n"joker, fruits  claw",10\n"say ""hi""",5\nbig bass,3\n';
    expect(keywordLinesFromFile('export.csv', csv)).toEqual(['joker, fruits  claw', 'say "hi"', 'big bass']);
  });

  it('detects semicolon and tab separated exports', () => {
    expect(keywordLinesFromFile('a.csv', 'Ключ;Объём\nbig bass;1\n10,000 wonders;2')).toEqual(['big bass', '10,000 wonders']);
    expect(keywordLinesFromFile('b.CSV', 'query\tclicks\nsweet bonanza\t4')).toEqual(['sweet bonanza']);
  });

  it('treats a one-column CSV as whole lines', () => {
    expect(keywordLinesFromFile('one.csv', 'Big Bass\nSweet Bonanza')).toEqual(['Big Bass', 'Sweet Bonanza']);
  });
});

describe('parseKeywordQuery', () => {
  const fallback = { locationCode: 2616, languageCode: 'pl' };
  it('defaults to volume descending over all stored keywords of the fallback scope', () => {
    expect(parseKeywordQuery(new URLSearchParams(''), fallback)).toEqual({
      scope: 'all', runId: null, locationCode: 2616, languageCode: 'pl', q: '', minVol: null, kdMax: null, hideNoKd: false, sort: 'volume', dir: 'desc', page: 1
    });
  });

  it('reads valid params and ignores malformed ones', () => {
    const query = parseKeywordQuery(new URLSearchParams('run=r1&loc=2840&lang=en&q=Big%20Bass&minVol=100&kdMax=40&hideNoKd=1&sort=kd&dir=asc&page=3'), fallback);
    expect(query).toMatchObject({ scope: 'run', runId: 'r1', locationCode: 2840, languageCode: 'en', q: 'big bass', minVol: 100, kdMax: 40, hideNoKd: true, sort: 'kd', dir: 'asc', page: 3 });
    const bad = parseKeywordQuery(new URLSearchParams('loc=abc&lang=<x>&minVol=-1&kdMax=101&hideNoKd=yes&sort=drop&dir=up&page=0'), fallback);
    expect(bad).toMatchObject({ locationCode: 2616, languageCode: 'pl', minVol: null, kdMax: null, hideNoKd: false, sort: 'volume', dir: 'desc', page: 1 });
  });
});

describe('lines with nothing to search for', () => {
  it('drops separators made of symbols and lone accents instead of paying for them', () => {
    const result = prepareKeywords(['&', '& .', '\u0301', '- & -', 'rock & roll']);
    expect(result.keywords).toEqual(['rock & roll']);
    expect(result.dropped.map((d) => d.reason)).toEqual(['empty', 'empty', 'empty', 'empty']);
  });
});

describe('uploaded file text', () => {
  it('reads UTF-8 and refuses a legacy code page instead of mangling letters', () => {
    expect(decodeKeywordFile(new TextEncoder().encode('szybka wypłata\nигровые автоматы'))).toBe('szybka wypłata\nигровые автоматы');
    // "wypłata" in Windows-1250: ł is the single byte 0xB3.
    expect(decodeKeywordFile(new Uint8Array([0x77, 0x79, 0x70, 0xb3, 0x61, 0x74, 0x61]))).toBeNull();
  });

  it('keeps a bare inch mark as text instead of merging the rest of the CSV', () => {
    expect(keywordLinesFromFile('list.csv', 'keyword;volume\n12" pizza oven;10\nbig bass;20\nsweet bonanza;30')).toEqual(['12" pizza oven', 'big bass', 'sweet bonanza']);
  });

  it('still keeps a line break inside a quoted field and survives a quote that never closes', () => {
    expect(keywordLinesFromFile('list.csv', 'keyword,volume\n"big\nbass",10\nzeus,20')).toEqual(['big\nbass', 'zeus']);
    expect(keywordLinesFromFile('list.csv', 'keyword,volume\nzeus,20\n"broken,10\nbig bass,30')).toEqual(['zeus', 'broken,10', 'big bass']);
  });
});
