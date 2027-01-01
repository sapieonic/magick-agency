import { describe, it, expect } from 'vitest';
import {
  normaliseEncodedUrlScope,
  normaliseUrlScope,
  redactAnalyticsProperties,
  redactInviteToken,
  redactWhatsAppLink,
  redactTokenQuery,
  stripJoinPageElements,
  stripUnmaskedElements,
} from '../../analytics/redact';
import { safeAnalyticsPath } from '../../api/error-analytics';

/**
 * The rules behind the PostHog boundary hook.
 *
 * The behaviour that matters is asserted at that boundary
 * (`analytics/posthog.test.ts`, on `before_send`). What is pinned HERE is the
 * design decision underneath it, because it is the one a future reader is most
 * likely to undo: this is keyed on the PATH and not on how random the segment
 * looks.
 */

describe('redactInviteToken', () => {
  const TOKEN = 'Xk8sQ2vLp7NmR4tYwZ1aB3cD5eF6gH9jK0lM2nO4pQ6';

  it('redacts the token wherever the string carries it', () => {
    expect(redactInviteToken(`/agency/join/${TOKEN}`)).toBe('/agency/join/:token');
    expect(redactInviteToken(`https://app.example.com/agency/join/${TOKEN}?utm=mail`))
      .toBe('https://app.example.com/agency/join/:token?utm=mail');
    // As prose, which is how it reaches an autocapture `$el_text`.
    expect(redactInviteToken(`Your link: https://app.mv.com/agency/join/${TOKEN} — opens once`))
      .toBe('Your link: https://app.mv.com/agency/join/:token — opens once');
  });

  it('redacts a token that ENTROPY detection would miss', () => {
    /*
      This is the whole reason `isHighEntropyTokenLikeSegment` is not reused here.
      That predicate requires a digit, because it is guessing at paths whose shape
      it does not know. A base64url token need not contain one — the server mints 32
      random bytes, so roughly one token in 1,500 has no digit at all — and
      "usually redacted" is not a property worth having for a live credential.

      The contrast is asserted rather than described: the same URL through the
      entropy path keeps its token.
    */
    const noDigits = 'QwErTyUiOpAsDfGhJkLzXcVbNmQwErTyUiOpAsDfGhJ';
    expect(/\d/.test(noDigits)).toBe(false);

    expect(redactInviteToken(`/agency/join/${noDigits}`)).toBe('/agency/join/:token');
    expect(safeAnalyticsPath(`/agency/join/${noDigits}`)).toContain(noDigits);
  });

  it('redacts the workspace invite page’s token too', () => {
    /*
      `/join/:token` is where every non-agent invite now lands, and its token is
      exactly as live as the agent's: whoever holds it claims the membership. A
      rule keyed only on `/agency/join/` would have published every operator's
      and admin's invitation in the envelope of every capture on that page.
    */
    expect(redactInviteToken(`/join/${TOKEN}`)).toBe('/join/:token');
    expect(redactInviteToken(`https://app.example.com/join/${TOKEN}?utm=mail`))
      .toBe('https://app.example.com/join/:token?utm=mail');
    expect(redactInviteToken(`Your link: https://app.mv.com/join/${TOKEN} — opens once`))
      .toBe('Your link: https://app.mv.com/join/:token — opens once');
    // Idempotent, and the bare prefix is not a token.
    expect(redactInviteToken('/join/:token')).toBe('/join/:token');
    expect(redactInviteToken('/join')).toBe('/join');
  });

  it('covers the API spelling of the token as well as the page one', () => {
    expect(redactInviteToken(`/invites/${TOKEN}`)).toBe('/invites/:token');
    expect(redactInviteToken(`/invites/${TOKEN}/claim`)).toBe('/invites/:token/claim');
  });

  it('leaves /invites/resend alone, because it is a route and not a secret', () => {
    // Redacting it would make an endpoint that is worth distinguishing in a
    // funnel indistinguishable from every claim in the product.
    expect(redactInviteToken('/invites/resend')).toBe('/invites/resend');
    expect(redactInviteToken('https://api.mv.com/invites/resend')).toBe('https://api.mv.com/invites/resend');
  });

  it('is idempotent, and leaves everything else untouched', () => {
    expect(redactInviteToken('/agency/join/:token')).toBe('/agency/join/:token');
    expect(redactInviteToken('/agency/campaigns/abc')).toBe('/agency/campaigns/abc');
    expect(redactInviteToken('/agency/join')).toBe('/agency/join');
  });
});

describe('redactTokenQuery', () => {
  const TOKEN = 'q9Zt-Lw3xYb_4Nc8';

  it('takes the single-use token out of a listener socket URL, keeping the rest', () => {
    expect(redactTokenQuery(`/proxy/agency/listen/s-1/l-1?token=${TOKEN}`)).toBe('/proxy/agency/listen/s-1/l-1?token=:token');
    expect(redactTokenQuery(`wss://api.example/proxy/agency/listen/s-1/l-1?a=1&token=${TOKEN}&b=2`)).toBe(
      'wss://api.example/proxy/agency/listen/s-1/l-1?a=1&token=:token&b=2',
    );
    expect(redactTokenQuery(`opening "/proxy/agency/listen/s/l?token=${TOKEN}" failed`)).toBe('opening "/proxy/agency/listen/s/l?token=:token" failed');
  });

  it('takes a token parameter out of any URL, and leaves one without it alone', () => {
    expect(redactTokenQuery('/proxy/agency/station?token=abc')).toBe('/proxy/agency/station?token=:token');
    expect(redactTokenQuery('/x?TOKEN=abc&mytoken=keep')).toBe('/x?TOKEN=:token&mytoken=keep');
    expect(redactTokenQuery('/proxy/agency/live-calls/c-1/listen')).toBe('/proxy/agency/live-calls/c-1/listen');
    expect(redactTokenQuery('a token=abc in prose')).toBe('a token=abc in prose');
  });

  it('is applied at the PostHog boundary', () => {
    const out = redactAnalyticsProperties({ url: `/proxy/agency/listen/s-1/l-1?token=${TOKEN}` });
    expect(JSON.stringify(out)).not.toContain(TOKEN);
  });
});

describe('redactAnalyticsProperties', () => {
  const TOKEN = 'Xk8sQ2vLp7NmR4tYwZ1aB3cD5eF6gH9jK0lM2nO4pQ6';

  it('reaches nested arrays and objects, which is where autocapture puts it', () => {
    const out = redactAnalyticsProperties({
      $current_url: `https://app.mv.com/agency/join/${TOKEN}`,
      $elements: [{ tag_name: 'span', $el_text: `/agency/join/${TOKEN}` }],
      count: 2,
    });

    expect(JSON.stringify(out)).not.toContain(TOKEN);
    expect(out.count).toBe(2);
  });

  it('returns the SAME object when there was nothing to redact', () => {
    // Every capture in the app runs through this; the overwhelmingly common one
    // must cost a walk and no allocation.
    const props = { $current_url: 'https://app.mv.com/app/calls', n: 1 };
    expect(redactAnalyticsProperties(props)).toBe(props);
  });

  it('does not rebuild a class instance as a bare object', () => {
    const at = new Date('2026-09-05T00:00:00.000Z');
    const out = redactAnalyticsProperties({ at, url: `/agency/join/${TOKEN}` });
    expect(out.at).toBe(at);
    expect(out.url).toBe('/agency/join/:token');
  });
});

describe('normaliseUrlScope', () => {
  /*
    Signed-in pages live under `/t/<tenantId>/a/<accountId>`, and posthog-js copies
    the address into every capture. Without this, one page is one path per tenant
    and account in PostHog, and the ids ride in URL properties. The groups and
    super properties already carry them.
  */
  const TENANT = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
  const ACCOUNT = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
  const SCOPE = `/t/${TENANT}/a/${ACCOUNT}`;

  it('normalises a bare pathname and keeps the app path', () => {
    expect(normaliseUrlScope(`${SCOPE}/agency/campaigns`)).toBe('/t/:tenant/a/:account/agency/campaigns');
    // The scope root on its own.
    expect(normaliseUrlScope(SCOPE)).toBe('/t/:tenant/a/:account');
  });

  it('normalises a full URL, keeping its origin, query and hash', () => {
    expect(normaliseUrlScope(`https://app.example.com${SCOPE}/agency/campaigns/c1?tab=insights#top`))
      .toBe('https://app.example.com/t/:tenant/a/:account/agency/campaigns/c1?tab=insights#top');
    expect(normaliseUrlScope(`http://localhost:5175${SCOPE}?next=x`))
      .toBe('http://localhost:5175/t/:tenant/a/:account?next=x');
  });

  it('leaves an unscoped path or URL unchanged', () => {
    for (const value of [
      '/agency/campaigns',
      'https://app.example.com/dialer?x=1',
      '/login',
      '$direct',
      // `/t/` that is not at the start of the path is not a scope.
      `/agency${SCOPE}/campaigns`,
    ]) {
      expect(normaliseUrlScope(value)).toBe(value);
    }
  });

  it('is idempotent', () => {
    expect(normaliseUrlScope('/t/:tenant/a/:account/agency')).toBe('/t/:tenant/a/:account/agency');
  });

  it('runs across the whole property bag, autocapture hrefs included', () => {
    const out = redactAnalyticsProperties({
      $current_url: `https://app.example.com${SCOPE}/agency/campaigns?tab=x`,
      $pathname: `${SCOPE}/agency/campaigns`,
      $referrer: `https://app.example.com${SCOPE}/dialer`,
      $elements: [{ tag_name: 'a', attr__href: `${SCOPE}/agency/roster` }],
      $elements_chain: `a:attr__href="${SCOPE}/agency/roster"href="${SCOPE}/agency/roster"nth-child="1"`,
    });

    expect(out).toEqual({
      $current_url: 'https://app.example.com/t/:tenant/a/:account/agency/campaigns?tab=x',
      $pathname: '/t/:tenant/a/:account/agency/campaigns',
      $referrer: 'https://app.example.com/t/:tenant/a/:account/dialer',
      $elements: [{ tag_name: 'a', attr__href: '/t/:tenant/a/:account/agency/roster' }],
      $elements_chain:
        'a:attr__href="/t/:tenant/a/:account/agency/roster"href="/t/:tenant/a/:account/agency/roster"nth-child="1"',
    });
    expect(JSON.stringify(out)).not.toContain(TENANT);
    expect(JSON.stringify(out)).not.toContain(ACCOUNT);
  });

  // The bag's cheap pre-check (`MAY_HOLD_SCOPE_RE`) must not skip what the router
  // matches: its markers are case-insensitive, and an encoded scope has no `/t/`.
  it('normalises upper-case markers and a scope that is only percent-encoded', () => {
    const upper = SCOPE.replace('/t/', '/T/').replace('/a/', '/A/');
    const out = redactAnalyticsProperties({
      $pathname: `${upper}/agency`,
      $elements_chain: `a:href="${upper}/dialer"`,
      next: `/login?next=${encodeURIComponent(upper).toUpperCase()}`,
    });

    expect(out).toEqual({
      $pathname: '/t/:tenant/a/:account/agency',
      $elements_chain: 'a:href="/t/:tenant/a/:account/dialer"',
      next: `/login?next=${encodeURIComponent('/t/:tenant/a/:account')}`,
    });
  });

  it('still redacts a join link, scoped or not', () => {
    const TOKEN = 'Xk8sQ2vLp7NmR4tYwZ1aB3cD5eF6gH9jK0lM2nO4pQ6';
    const out = redactAnalyticsProperties({
      $current_url: `https://app.example.com/agency/join/${TOKEN}?utm=mail`,
      $pathname: `/join/${TOKEN}`,
      // The instant a scoped URL strays onto an invite page, before the router
      // replaces it with the bare one.
      stray: `https://app.example.com${SCOPE}/join/${TOKEN}`,
    });

    expect(out).toEqual({
      $current_url: 'https://app.example.com/agency/join/:token?utm=mail',
      $pathname: '/join/:token',
      stray: 'https://app.example.com/t/:tenant/a/:account/join/:token',
    });
  });

  /*
    `RequireAuth` carries a scoped deep link through sign-in percent-encoded in
    `?next=`, so the sign-in page's own URL would otherwise carry both ids.
  */
  it('normalises a scope percent-encoded in a query value (the sign-in page `next`)', () => {
    const next = encodeURIComponent(`${SCOPE}/agency/campaigns?tab=insights`);
    const out = redactAnalyticsProperties({
      $current_url: `https://app.example.com/agency/login?next=${next}`,
      bare: `/login?next=${encodeURIComponent(SCOPE)}&session=expired`,
      lower: `/login?next=${encodeURIComponent(`${SCOPE}/dialer`).toLowerCase()}`,
    });

    expect(out).toEqual({
      $current_url: `https://app.example.com/agency/login?next=${encodeURIComponent('/t/:tenant/a/:account/agency/campaigns?tab=insights')}`,
      bare: `/login?next=${encodeURIComponent('/t/:tenant/a/:account')}&session=expired`,
      lower: `/login?next=${encodeURIComponent('/t/:tenant/a/:account')}%2fdialer`,
    });
    expect(JSON.stringify(out)).not.toContain(TENANT);
    expect(JSON.stringify(out)).not.toContain(ACCOUNT);
  });

  it('leaves an encoded value that is not a scope alone', () => {
    for (const value of [
      `/login?next=${encodeURIComponent('/agency/campaigns')}`,
      '/login?q=%2Ftea%2Fand%2Fa%2Fbiscuit',
      '/login?next=%2Ft%2F',
    ]) {
      expect(normaliseEncodedUrlScope(value)).toBe(value);
    }
  });
});

describe('stripJoinPageElements', () => {
  /**
   * The second line behind the join pages' `ph-no-capture` card: an autocapture
   * on either invite page loses its DOM-derived payload, because on both pages
   * that payload is the invitee's address, the inviter's name and the workspace's
   * name. Pinned for BOTH routes because the workspace page is the newer one, and
   * a rule written when there was one page is exactly how the second goes
   * uncovered.
   */
  const click = (pathname: string) => ({
    $pathname: pathname,
    $elements: [{ tag_name: 'span', $el_text: 'priya@acme.com' }],
    $elements_chain: 'span:text="priya@acme.com"',
    $event_type: 'click',
  });

  it.each(['/agency/join/:token', '/join/:token', 'https://app.mv.com/join/:token'])(
    'drops the element payload on %s',
    (pathname) => {
      const out = stripJoinPageElements(click(pathname)) as Record<string, unknown>;
      expect(out.$elements).toBeUndefined();
      expect(out.$elements_chain).toBeUndefined();
      expect(out.$event_type).toBe('click');
    },
  );

  it('leaves every other page’s payload alone', () => {
    const props = click('/app/team');
    expect(stripJoinPageElements(props)).toBe(props);
  });
});

describe('stripUnmaskedElements (SEC69)', () => {
  /**
   * The second line behind `mask_all_text` / `mask_all_element_attributes`: a capture that still
   * carries an element's text or attributes, anywhere, loses its element payload.
   */
  const masked = {
    $event_type: 'click',
    $elements: [{ tag_name: 'button', nth_child: 1, nth_of_type: 1 }],
    $elements_chain: 'button:nth-child="1"nth-of-type="1";td:nth-child="3"nth-of-type="3"',
  };

  it('leaves a masked capture as it is', () => {
    expect(stripUnmaskedElements(masked)).toBe(masked);
    const noElements = { $event_type: 'pageview' };
    expect(stripUnmaskedElements(noElements)).toBe(noElements);
  });

  it.each([
    ['text in the chain', { $elements_chain: 'td:nth-child="2"nth-of-type="2"text="Rahul Verma"' }],
    ['an href in the chain', { $elements_chain: 'a:href="tel:+919876543210"nth-child="1"nth-of-type="1"' }],
    ['an attribute in the chain', { $elements_chain: 'button:attr__aria-label="Call Rahul"nth-child="1"nth-of-type="1"' }],
    ['an id in the chain', { $elements_chain: 'button:attr_id="row-9876543210"nth-child="1"nth-of-type="1"' }],
    ['$el_text on the event', { $el_text: 'Rahul Verma' }],
    ['text on an element', { $elements: [{ tag_name: 'td', $el_text: 'Rahul Verma' }] }],
    ['an attribute on an element', { $elements: [{ tag_name: 'a', attr__title: '+91 98765 43210' }] }],
  ])('drops the element payload when it carries %s', (_what, extra) => {
    const out = stripUnmaskedElements({ ...masked, ...extra }) as Record<string, unknown>;
    expect(out.$elements).toBeUndefined();
    expect(out.$elements_chain).toBeUndefined();
    expect(out.$el_text).toBeUndefined();
    expect(out.$event_type).toBe('click');
  });
});

describe('redactWhatsAppLink (docs/mobile-number-sign-in.md MN11)', () => {
  const MESSAGE = encodeURIComponent('Open https://app.mv.com/agency/join/Xk8sQ2vLp7NmR4tY');
  const LINK = `https://wa.me/919876544821?text=${MESSAGE}`;

  it('takes the number, and the token inside the message, out of a share link', () => {
    expect(redactWhatsAppLink(LINK)).toBe('https://wa.me/:number');
    expect(redactWhatsAppLink(`a href="${LINK}" b`)).toBe('a href="https://wa.me/:number" b');
    expect(redactWhatsAppLink('https://app.mv.com/agency')).toBe('https://app.mv.com/agency');
  });

  it('is applied at the PostHog boundary', () => {
    const out = JSON.stringify(redactAnalyticsProperties({ $external_click_url: LINK, $elements: [{ attr__href: LINK }] }));
    expect(out).not.toContain('9876544821');
    expect(out).not.toContain('Xk8sQ2vLp7NmR4tY');
  });
});
