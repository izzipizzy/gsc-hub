import { describe, it, expect, vi } from 'vitest';
import { IndexProviderError } from '../src/lib/server/index-check-providers';
import { dataForSeoCall, matchToRequested, parseKeywordDifficulty, parseLocations, parseSearchVolume, requestSearchVolume,
  SEARCH_VOLUME_PATH } from '../src/lib/server/keyword-providers';

const credentials = { provider: 'dataforseo' as const, login: 'private-login@example.com', secret: 'private-secret' };
const envelope = (result: unknown, extra: Record<string, unknown> = {}) => ({
  status_code: 20000, cost: 0.075, tasks: [{ status_code: 20000, cost: 0.075, result, ...extra }]
});

describe('parseSearchVolume', () => {
  it('reads volume, competition, bids and monthly history; null volume stays null', () => {
    const parsed = parseSearchVolume(envelope([
      { keyword: 'big bass', competition: 'LOW', competition_index: 12, search_volume: 1300, cpc: 0.34,
        low_top_of_page_bid: 0.12, high_top_of_page_bid: 0.53,
        monthly_searches: [{ year: 2026, month: 10, search_volume: 1300 }, { year: 2025, month: 11, search_volume: 900 }, { year: 2026, month: 1, search_volume: null }] },
      { keyword: 'rare slot', competition: null, competition_index: null, search_volume: null, cpc: null, monthly_searches: null }
    ]));
    expect(parsed.costUsd).toBe(0.075);
    expect(parsed.items[0]).toEqual({ keyword: 'big bass', searchVolume: 1300, competition: 'LOW', competitionIndex: 12, cpc: 0.34,
      lowBid: 0.12, highBid: 0.53, monthly: [['2025-11', 900], ['2026-01', null], ['2026-10', 1300]] });
    expect(parsed.items[1]).toMatchObject({ keyword: 'rare slot', searchVolume: null, competition: null, competitionIndex: null, cpc: null, monthly: [] });
  });

  it('accepts competition as a 0..1 share as well as a level', () => {
    const parsed = parseSearchVolume(envelope([{ keyword: 'a', competition: 0.82, search_volume: 10 }, { keyword: 'b', competition: 'medium' }]));
    expect(parsed.items[0]).toMatchObject({ competition: 'HIGH', competitionIndex: 82 });
    expect(parsed.items[1]).toMatchObject({ competition: 'MEDIUM', competitionIndex: null });
  });

  it('treats an empty result as no data rather than a failure', () => {
    expect(parseSearchVolume(envelope(null)).items).toEqual([]);
    expect(parseSearchVolume({ status_code: 20000, tasks: [{ status_code: 40102, result: null }] }).items).toEqual([]);
  });
});

describe('parseKeywordDifficulty', () => {
  it('reads difficulty and keeps a missing estimate as null', () => {
    const parsed = parseKeywordDifficulty(envelope([{ items: [{ keyword: 'big bass', keyword_difficulty: 41 }, { keyword: 'rare slot', keyword_difficulty: null }, { keyword: 'x', keyword_difficulty: 140 }] }], { cost: 0.0102 }));
    expect(parsed.items).toEqual([{ keyword: 'big bass', keywordDifficulty: 41 }, { keyword: 'rare slot', keywordDifficulty: null }, { keyword: 'x', keywordDifficulty: null }]);
    expect(parseKeywordDifficulty(envelope([{ items: null }])).items).toEqual([]);
  });
});

describe('DataForSEO error envelopes', () => {
  const cases: [string, unknown, string, boolean][] = [
    ['top-level 40100', { status_code: 40100, status_message: 'You are not authorized' }, 'auth', false],
    ['top-level 40200', { status_code: 40200, status_message: 'Payment Required' }, 'quota', false],
    ['task 40210', { status_code: 20000, tasks: [{ status_code: 40210 }] }, 'quota', false],
    ['task 40202', { status_code: 20000, tasks: [{ status_code: 40202 }] }, 'rate_limit', true],
    ['top-level 50000', { status_code: 50000, status_message: 'Internal Error' }, 'provider', true],
    ['task 40501', { status_code: 20000, tasks: [{ status_code: 40501, status_message: 'Invalid Field: keywords' }] }, 'provider', false],
    ['no tasks', { status_code: 20000, tasks: [] }, 'provider', false]
  ];
  it.each(cases)('%s -> %s (retryable %s)', (_name, data, code, retryable) => {
    for (const parse of [parseSearchVolume, parseKeywordDifficulty]) {
      const failure = (() => { try { parse(data); } catch (e) { return e; } })() as IndexProviderError;
      expect(failure).toBeInstanceOf(IndexProviderError);
      expect(failure.code).toBe(code);
      expect(failure.retryable).toBe(retryable);
      expect(failure.message).not.toContain('Invalid Field'); // provider text is never echoed
    }
  });
});

describe('dataForSeoCall', () => {
  it('posts one task with Basic auth to the live endpoint', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(envelope([]))));
    await requestSearchVolume(credentials, { keywords: ['big bass'], locationCode: 2616, languageCode: 'pl' }, { fetch });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`https://api.dataforseo.com${SEARCH_VOLUME_PATH}`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Basic ' + Buffer.from('private-login@example.com:private-secret').toString('base64'));
    expect(JSON.parse(init.body)).toEqual([{ keywords: ['big bass'], location_code: 2616, language_code: 'pl' }]);
  });

  it.each([
    [401, 'auth', false], [403, 'auth', false], [402, 'quota', false], [429, 'rate_limit', true], [500, 'provider', true], [404, 'provider', false]
  ] as const)('maps HTTP %i to %s without echoing the body', async (status, code, retryable) => {
    const fetch = vi.fn().mockResolvedValue(new Response('{"status_message":"private-secret leaked"}', { status }));
    const failure = await dataForSeoCall(credentials, SEARCH_VOLUME_PATH, [], { fetch }).catch((e: IndexProviderError) => e) as IndexProviderError;
    expect(failure).toMatchObject({ code, retryable });
    expect(failure.message).not.toContain('private');
  });

  it('never echoes a transport error, which may carry request details', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('connect ECONNREFUSED private-login@example.com:private-secret'));
    const failure = await dataForSeoCall(credentials, SEARCH_VOLUME_PATH, [], { fetch }).catch((e: IndexProviderError) => e) as IndexProviderError;
    expect(failure).toMatchObject({ code: 'network', retryable: true });
    expect(failure.message).not.toContain('private');
  });

  it('reports a non-JSON body as a provider error', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('<html>gateway</html>'));
    await expect(dataForSeoCall(credentials, SEARCH_VOLUME_PATH, [], { fetch })).rejects.toMatchObject({ code: 'provider' });
  });
});

describe('parseLocations', () => {
  it('keeps countries only, with their Google languages, sorted by name', () => {
    const countries = parseLocations(envelope([
      { location_code: 2616, location_name: 'Poland', country_iso_code: 'PL', location_type: 'Country',
        available_languages: [{ available_sources: ['google', 'bing'], language_name: 'Polish', language_code: 'pl' }, { available_sources: ['bing'], language_name: 'English', language_code: 'en' }] },
      { location_code: 1011969, location_name: 'Warsaw,Masovian Voivodeship,Poland', location_type: 'City', available_languages: [{ language_name: 'Polish', language_code: 'pl' }] },
      { location_code: 2276, location_name: 'Germany', country_iso_code: 'DE', location_type: 'Country', available_languages: [{ language_name: 'German', language_code: 'de' }] }
    ]));
    expect(countries).toEqual([
      { code: 2276, name: 'Germany', iso: 'DE', languages: [{ code: 'de', name: 'German' }] },
      { code: 2616, name: 'Poland', iso: 'PL', languages: [{ code: 'pl', name: 'Polish' }] }
    ]);
  });
});

describe('matchToRequested', () => {
  it('matches exact keywords first and falls back to letters and digits', () => {
    const items = [{ keyword: 'big bass' }, { keyword: 'hold n win' }, { keyword: 'unrequested' }];
    const matched = matchToRequested(['big bass', "hold 'n win", 'missing'], items);
    expect(matched.get('big bass')).toBe(items[0]);
    expect(matched.get("hold 'n win")).toBe(items[1]);
    expect(matched.has('missing')).toBe(false);
    expect(matched.size).toBe(2);
  });
  it('gives every merged near-duplicate the item Google returned for it', () => {
    const matched = matchToRequested(['big-bass', 'big bass', 'zeus'], [{ keyword: 'big bass', v: 1 }]);
    expect(matched.get('big bass')).toEqual({ keyword: 'big bass', v: 1 });
    expect(matched.get('big-bass')).toEqual({ keyword: 'big bass', v: 1 });
    expect(matched.has('zeus')).toBe(false);
  });
});
