import { describe, expect, it } from 'vitest';
import { isPathAllowedByRobots } from '../../src/domain/robots.js';

describe('isPathAllowedByRobots (RFC 9309 subset)', () => {
  it('allows everything for an empty Disallow (apply.workable.com)', () => {
    const robots =
      'User-agent: *\nContent-Signal: search=yes, ai-input=yes, ai-train=no\nDisallow: \n';
    expect(isPathAllowedByRobots(robots, '/api/v1/widget/accounts/huggingface')).toBe(true);
  });

  it('blocks a tenant that disallows the whole site (polestar.teamtailor.com)', () => {
    const robots =
      'User-Agent: *\nDisallow: /\nContent-Signal: search=no, ai-train=no, ai-input=no\n';
    expect(isPathAllowedByRobots(robots, '/jobs.rss')).toBe(false);
  });

  it('only applies the * group when no specific group matches', () => {
    const robots = [
      'User-Agent: aihitdata',
      'Disallow: /',
      '',
      'User-Agent: *',
      'Disallow: /app/',
      'Disallow: /jobs/internal/',
    ].join('\n');
    expect(isPathAllowedByRobots(robots, '/jobs.rss')).toBe(true);
    expect(isPathAllowedByRobots(robots, '/jobs/internal/1')).toBe(false);
  });

  it('uses the longest match and lets Allow win ties', () => {
    const robots = 'User-agent: *\nDisallow: /api/\nAllow: /api/offers/\n';
    expect(isPathAllowedByRobots(robots, '/api/offers/')).toBe(true);
    expect(isPathAllowedByRobots(robots, '/api/other')).toBe(false);
  });

  it('supports * and $ wildcards', () => {
    const robots = 'User-agent: *\nDisallow: /*.xml$\n';
    expect(isPathAllowedByRobots(robots, '/xml')).toBe(true);
    expect(isPathAllowedByRobots(robots, '/feed.xml')).toBe(false);
    expect(isPathAllowedByRobots(robots, '/feed.xml?x=1')).toBe(true);
  });

  it('treats HTML or empty bodies as having no rules', () => {
    expect(isPathAllowedByRobots('<html><body>redirected</body></html>', '/api/offers/')).toBe(
      true,
    );
    expect(isPathAllowedByRobots('', '/xml')).toBe(true);
  });

  it('groups consecutive user-agent lines together', () => {
    const robots = 'User-agent: foo\nUser-agent: *\nDisallow: /private\n';
    expect(isPathAllowedByRobots(robots, '/private/x')).toBe(false);
  });
});
