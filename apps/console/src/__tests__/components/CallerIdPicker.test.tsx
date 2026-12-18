import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CallerIdPicker } from '../../pages/agency/CallerIdPicker';
import { SERVICE_CARRIER, type CarrierChoice } from '../../utils/agencyCarriers';

/**
 * The excluded-numbers sentence, rendered.
 *
 * It shipped reading *"…dial through Swaronly."* — a missing space, not a bad
 * provider name. The alias sat at the end of a source line with `only.` wrapped
 * onto the next, and JSX discards the leading newline and indent of a text node,
 * so no space survived between the two.
 *
 * That is a class of bug no type check and no unit test over a `*Copy.ts` module
 * can see, because the string does not exist until the JSX is rendered — the two
 * halves are separate nodes. It reached production on two screens (campaign
 * Settings and the builder, which share this component) because nothing rendered
 * this sentence.
 *
 * So this file asserts the composed output rather than any constant.
 */

const CRED_A = '11111111-1111-4111-8111-111111111111';
const CRED_B = '22222222-2222-4222-8222-222222222222';
const CRED_VL = '44444444-4444-4444-8444-444444444444';
const TENANT_A: CarrierChoice = { telephony_provider: 'plivo', telephony_credential_id: CRED_A };
/** A tenant's own account on the same carrier as the service's (docs/carriers.md CR6, CR10). */
const TENANT_VL: CarrierChoice = { telephony_provider: 'voicelink', telephony_credential_id: CRED_VL };

const numbers = [
  {
    phone_number_id: 'pn-1',
    phone_number: '+912200000001',
    provider_name: 'voicelink',
    provider_display_name: 'VoiceLink',
    telephony_credential_id: null,
    label: 'Outbound 1',
    is_default: true,
  },
  {
    phone_number_id: 'pn-2',
    phone_number: '+912200000002',
    provider_name: 'vobiz',
    provider_display_name: 'VoBiz',
    label: 'Other 1',
    is_default: false,
  },
  {
    phone_number_id: 'pn-3',
    phone_number: '+912200000003',
    provider_name: 'vobiz',
    provider_display_name: 'VoBiz',
    label: 'Other 2',
    is_default: false,
  },
  {
    phone_number_id: 'pn-4',
    phone_number: '+14155550104',
    provider_name: 'plivo',
    provider_display_name: 'Plivo',
    telephony_credential_id: CRED_A,
    label: 'Own A',
    is_default: false,
  },
  {
    phone_number_id: 'pn-5',
    phone_number: '+14155550105',
    provider_name: 'plivo',
    provider_display_name: 'Plivo',
    telephony_credential_id: CRED_B,
    label: 'Own B',
    is_default: false,
  },
  {
    // Added by hand onto the tenant's own VoiceLink account: the service's carrier, not its account.
    phone_number_id: 'pn-6',
    phone_number: '+912200000006',
    provider_name: 'voicelink',
    provider_display_name: 'VoiceLink',
    telephony_credential_id: CRED_VL,
    label: 'Own direct',
    is_default: false,
  },
];

vi.mock('../../hooks/usePhoneNumbers', () => ({
  usePhoneNumbers: () => ({
    phoneNumbers: numbers,
    loading: false,
    error: null,
    reload: vi.fn(),
    defaultNumber: '+912200000001',
  }),
}));

const shown = () => screen.queryAllByRole('checkbox').map((box) => box.closest('label')?.textContent ?? '');

describe('the excluded-numbers sentence', () => {
  it('keeps a space between the carrier name and the word after it', () => {
    const { container } = render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);

    const text = container.textContent ?? '';
    expect(text).not.toMatch(/Swaronly/);
    expect(text).toMatch(/dials through Swar only/);
  });

  it('counts and agrees in number with the numbers it excluded', () => {
    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);

    // Five of the six are on another carrier account, one of them on the same carrier.
    expect(screen.getByText(/5 numbers on other carrier accounts are not shown/)).toBeTruthy();
  });
});

describe('filtering by the campaign’s carrier account', () => {
  it('offers only the service’s own numbers for the service carrier: a same-carrier tenant number is not one', () => {
    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);
    expect(shown()).toEqual([expect.stringContaining('+912200000001')]);
  });

  it('offers only the numbers synced from THAT credential for a tenant’s own account', () => {
    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={TENANT_A} carrierLabel="Acme main" />);
    expect(shown()).toEqual([expect.stringContaining('+14155550104')]);
    // Named by alias and label, never by the carrier's identifier or vendor name.
    expect(screen.getByText(/dials through Pravah \(Acme main\) only/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/plivo/i);
  });

  it('keeps the service’s account and a tenant’s own account on the same carrier apart (CR9)', () => {
    const { unmount } = render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);
    // The tenant's VoiceLink number is pinned to its credential: never a service caller ID.
    expect(shown()).toEqual([expect.stringContaining('+912200000001')]);
    unmount();

    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={TENANT_VL} carrierLabel="Acme direct" />);
    expect(shown()).toEqual([expect.stringContaining('+912200000006')]);
    expect(screen.getByText(/dials through Swar \(Acme direct\) only/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/voicelink/i);
  });

  it('drops a service number from the selection when the campaign moves to the tenant’s own account on that carrier', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallerIdPicker selected={['+912200000001']} onChange={onChange} carrier={SERVICE_CARRIER} />);
    expect(onChange).not.toHaveBeenCalled();
    rerender(<CallerIdPicker selected={['+912200000001']} onChange={onChange} carrier={TENANT_VL} carrierLabel="Acme direct" />);
    expect(onChange).toHaveBeenCalledWith([]);
  });

  it('says so when the carrier account has no numbers on this account', () => {
    render(
      <CallerIdPicker
        selected={[]}
        onChange={vi.fn()}
        carrier={{ telephony_provider: 'plivo', telephony_credential_id: '33333333-3333-4333-8333-333333333333' }}
        carrierLabel="Acme spare"
      />,
    );
    expect(screen.getByText('No numbers on Pravah (Acme spare) are assigned to this account.')).toBeTruthy();
    expect(shown()).toEqual([]);
    // PL15: number assignment is support's to do, not the tenant's administrator's.
    expect(document.body.textContent).toMatch(/Contact support to have one assigned\./);
    expect(document.body.textContent).not.toMatch(/administrator/i);
  });
});

describe('a carrier account that is not active (PL4: its numbers are not listed)', () => {
  const OFF: CarrierChoice = { telephony_provider: 'plivo', telephony_credential_id: '33333333-3333-4333-8333-333333333333' };

  it('names the account as the cause, by its label, and sends the operator to support', () => {
    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={OFF} carrierLabel="Acme spare" carrierActive={false} />);
    expect(screen.getByText('This campaign’s carrier account, Pravah (Acme spare), is not active.')).toBeTruthy();
    expect(document.body.textContent).toMatch(/Contact support to have it\s+re-enabled, or choose another carrier\./);
    expect(screen.queryByText(/are assigned to this account/)).toBeNull();
    expect(document.body.textContent).not.toMatch(/plivo|administrator/i);
  });

  it('without its label (no longer listed) names the carrier only, never "your own account"', () => {
    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={OFF} carrierActive={false} />);
    expect(screen.getByText('This campaign’s Pravah carrier account is not active.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/your own account/);
  });
});

describe('a change of carrier', () => {
  it('drops the selected numbers that are not on the new carrier account, and only on a change', () => {
    const onChange = vi.fn();
    const selected = ['+912200000001', '+14155550104', '+19999999999'];
    const { rerender } = render(<CallerIdPicker selected={selected} onChange={onChange} carrier={SERVICE_CARRIER} />);
    // Mounting with a stored pool never prunes it: the pool is the campaign's as saved.
    expect(onChange).not.toHaveBeenCalled();

    // A new object naming the same account is not a change.
    rerender(<CallerIdPicker selected={selected} onChange={onChange} carrier={{ ...SERVICE_CARRIER }} />);
    expect(onChange).not.toHaveBeenCalled();

    rerender(<CallerIdPicker selected={selected} onChange={onChange} carrier={TENANT_A} />);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(['+14155550104']);
  });

  it('leaves the selection alone when every number fits the new account', () => {
    const onChange = vi.fn();
    const { rerender } = render(<CallerIdPicker selected={['+14155550104']} onChange={onChange} carrier={SERVICE_CARRIER} />);
    rerender(<CallerIdPicker selected={['+14155550104']} onChange={onChange} carrier={TENANT_A} />);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('a selected number the account no longer lists on this carrier account', () => {
  it('is shown as its own row with a Remove button, and counted', () => {
    const onChange = vi.fn();
    render(<CallerIdPicker selected={['+14155550104', '+14155550199']} onChange={onChange} carrier={TENANT_A} carrierLabel="Acme main" />);
    // Mounting never prunes it.
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByTestId('caller-id-unavailable').textContent).toMatch(/\+14155550199.*No longer available/);
    expect(screen.getByText(/^2 selected\./)).toBeTruthy();
    screen.getByRole('button', { name: 'Remove +14155550199' }).click();
    expect(onChange).toHaveBeenCalledWith(['+14155550104']);
  });

  it('is shown with the empty state too, when nothing on the account is available', () => {
    const onChange = vi.fn();
    render(
      <CallerIdPicker
        selected={['+14155550199']}
        onChange={onChange}
        carrier={{ telephony_provider: 'plivo', telephony_credential_id: '33333333-3333-4333-8333-333333333333' }}
        carrierLabel="Acme spare"
      />,
    );
    expect(screen.getByText('No numbers on Pravah (Acme spare) are assigned to this account.')).toBeTruthy();
    screen.getByRole('button', { name: 'Remove +14155550199' }).click();
    expect(onChange).toHaveBeenCalledWith([]);
  });
});

describe('the cards layout (campaign setup, step 1)', () => {
  const cards = () => screen.getByTestId('caller-id-cards');

  it('shows each number on the carrier as a card: spaced for reading, its label under it', () => {
    render(
      <CallerIdPicker layout="cards" legend="Customers will see this number" selected={[]} onChange={vi.fn()} carrier={TENANT_A} carrierLabel="Acme main" />,
    );
    expect(screen.getByRole('group', { name: 'Customers will see this number' })).toBe(cards());
    const card = screen.getByRole('checkbox', { name: '+1 415 555 0104' });
    expect(card.closest('label')?.textContent).toContain('Own A');
    // Only this carrier account's numbers, and the others still named.
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    expect(screen.getByText(/dials through Pravah \(Acme main\) only/)).toBeTruthy();
    expect(screen.getByText('Pick at least one number. Pick more than one to rotate numbers. Most campaigns need one.')).toBeTruthy();
  });

  it('spaces an Indian number and marks the default', () => {
    render(<CallerIdPicker layout="cards" selected={['+912200000001']} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);
    const card = screen.getByRole('checkbox', { name: '+91 22000 00001' }) as HTMLInputElement;
    expect(card.checked).toBe(true);
    expect(card.closest('label')?.textContent).toContain('Default');
    expect(screen.getByText('Pick more than one to rotate numbers. Most campaigns need one.')).toBeTruthy();
  });

  it('adds and removes one number at a time, keeping the pool’s order and a number no longer available', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CallerIdPicker layout="cards" selected={['+14155550199']} onChange={onChange} carrier={TENANT_A} carrierLabel="Acme main" />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '+1 415 555 0104' }));
    expect(onChange).toHaveBeenLastCalledWith(['+14155550199', '+14155550104']);

    rerender(
      <CallerIdPicker layout="cards" selected={['+14155550199', '+14155550104']} onChange={onChange} carrier={TENANT_A} carrierLabel="Acme main" />,
    );
    fireEvent.click(screen.getByRole('checkbox', { name: '+1 415 555 0104' }));
    expect(onChange).toHaveBeenLastCalledWith(['+14155550199']);
    // The number no longer available keeps its own row and Remove, as in the list.
    expect(screen.getByTestId('caller-id-unavailable').textContent).toMatch(/No longer available/);
    fireEvent.click(screen.getByRole('button', { name: 'Remove +14155550199' }));
    expect(onChange).toHaveBeenLastCalledWith(['+14155550104']);
  });

  it('prunes on a change of carrier, as the list does', () => {
    const onChange = vi.fn();
    const selected = ['+912200000001', '+14155550104'];
    const { rerender } = render(<CallerIdPicker layout="cards" selected={selected} onChange={onChange} carrier={SERVICE_CARRIER} />);
    expect(onChange).not.toHaveBeenCalled();
    rerender(<CallerIdPicker layout="cards" selected={selected} onChange={onChange} carrier={TENANT_A} />);
    expect(onChange).toHaveBeenCalledWith(['+14155550104']);
  });

  it('keeps the empty state, under the field’s name', () => {
    render(
      <CallerIdPicker
        layout="cards"
        legend="Customers will see this number"
        selected={[]}
        onChange={vi.fn()}
        carrier={{ telephony_provider: 'plivo', telephony_credential_id: '33333333-3333-4333-8333-333333333333' }}
        carrierLabel="Acme spare"
      />,
    );
    expect(screen.getByText('Customers will see this number')).toBeTruthy();
    expect(screen.getByText('No numbers on Pravah (Acme spare) are assigned to this account.')).toBeTruthy();
    expect(screen.queryByTestId('caller-id-cards')).toBeNull();
  });

  it('leaves the list layout as it was by default', () => {
    render(<CallerIdPicker selected={[]} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);
    expect(screen.queryByTestId('caller-id-cards')).toBeNull();
    expect(shown()).toEqual([expect.stringContaining('+912200000001')]);
  });
});

describe('a stored number the campaign may not dial (caller-ID standing, AN6, AN7)', () => {
  it('says why, offers Remove, and never shows it as a number to pick, even when the list still has it', () => {
    const onChange = vi.fn();
    render(
      <CallerIdPicker
        layout="cards"
        selected={['+912200000001', '+912200000077']}
        onChange={onChange}
        carrier={SERVICE_CARRIER}
        standing={new Map([['+912200000001', 'retired'], ['+912200000077', 'other_accounts']])}
      />,
    );
    // The listed number is not a card any more: nothing to tick.
    expect(screen.queryByRole('checkbox', { name: '+91 22000 00001' })).toBeNull();
    const rows = screen.getAllByTestId('caller-id-unavailable').map((r) => r.textContent);
    expect(rows).toEqual([
      expect.stringContaining('This number has been retired. It’s skipped when dialling.'),
      expect.stringContaining('No longer allowed for this account. It’s skipped when dialling.'),
    ]);
    // Each carries its own reason, so the generic sentence is not said as well.
    expect(screen.queryByText(/no longer available\s+to this account/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Remove +912200000077' }));
    expect(onChange).toHaveBeenCalledWith(['+912200000001']);
  });

  it('words a number no longer in the organisation’s inventory', () => {
    render(
      <CallerIdPicker
        selected={['+912200000088']}
        onChange={vi.fn()}
        carrier={SERVICE_CARRIER}
        standing={new Map([['+912200000088', 'not_in_inventory']])}
      />,
    );
    expect(screen.getByTestId('caller-id-standing').textContent).toBe('Not one of your organisation’s numbers on this carrier account. It’s skipped when dialling.');
  });

  it('words a number on the organisation’s own carrier account, which a service-account campaign does not dial', () => {
    render(
      <CallerIdPicker
        selected={['+912200000066']}
        onChange={vi.fn()}
        carrier={SERVICE_CARRIER}
        standing={new Map([['+912200000066', 'own_carrier_account']])}
      />,
    );
    expect(screen.getByTestId('caller-id-standing').textContent)
      .toBe('This number is on your own carrier account, not the one this campaign dials on. It’s skipped when dialling.');
  });

  it('without a standing, keeps the generic "No longer available" for a number the account does not list', () => {
    render(<CallerIdPicker selected={['+912200000099']} onChange={vi.fn()} carrier={SERVICE_CARRIER} standing={new Map()} />);
    expect(screen.getByTestId('caller-id-unavailable').textContent).toContain('No longer available');
    expect(screen.queryByTestId('caller-id-standing')).toBeNull();
  });
});

describe('the default mark (AN8)', () => {
  it('marks the account’s own default when the server sends it, not the organisation’s', () => {
    const service = numbers[0] as Record<string, unknown>;
    const own = numbers[5] as Record<string, unknown>;
    service.account_default = false;
    own.account_default = true;
    try {
      const { unmount } = render(<CallerIdPicker layout="cards" selected={[]} onChange={vi.fn()} carrier={SERVICE_CARRIER} />);
      expect(screen.getByRole('checkbox', { name: '+91 22000 00001' }).closest('label')?.textContent).not.toContain('Default');
      unmount();
      render(<CallerIdPicker layout="cards" selected={[]} onChange={vi.fn()} carrier={TENANT_VL} />);
      expect(screen.getByRole('checkbox', { name: '+91 22000 00006' }).closest('label')?.textContent).toContain('Default');
    } finally {
      delete service.account_default;
      delete own.account_default;
    }
  });
});
