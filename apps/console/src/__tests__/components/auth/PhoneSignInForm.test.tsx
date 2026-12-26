import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('firebase/auth', async () => (await import('../../helpers/phoneAuth')).firebaseAuthMock);

import { PhoneSignInForm } from '../../../components/auth/phone/PhoneSignInForm';
import { SEND_TIMEOUT_MS } from '../../../components/auth/phone/usePhoneCode';
import { authError, enterCode, fb, NUMBER, resetPhoneAuth, sendCodeTo } from '../../helpers/phoneAuth';

const onCode = vi.fn();
const form = (props: Partial<Parameters<typeof PhoneSignInForm>[0]> = {}) =>
  render(<PhoneSignInForm callingCodes={['91']} submitLabel="Sign in" onCode={onCode} {...props} />);
const code = () => screen.getByLabelText('Code from the SMS') as HTMLInputElement;

beforeEach(() => {
  resetPhoneAuth();
  onCode.mockReset().mockImplementation(async (confirm: () => Promise<unknown>) => { await confirm(); });
});
afterEach(() => { vi.useRealTimers(); });

describe('the number step', () => {
  it('sends the number the way Firebase writes it, then moves to the code field', async () => {
    form();
    await sendCodeTo('098765 44821');

    expect(fb.signInWithPhoneNumber).toHaveBeenCalledWith(fb.auth, NUMBER, fb.verifiers[0]);
    expect(screen.getByText('+91 98765 44821')).toBeTruthy();
    expect(document.activeElement).toBe(code());
  });

  it('says what is wrong with a number, keeps the cursor there and sends nothing', async () => {
    form();
    await sendCodeTo('98765');

    expect(screen.getByRole('alert').textContent).toMatch(/too short/i);
    const field = screen.getByLabelText('Mobile number');
    expect(document.activeElement).toBe(field);
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toContain(screen.getByRole('alert').id);
    expect(fb.signInWithPhoneNumber).not.toHaveBeenCalled();
  });

  it('stops a number that is not the invited one before an SMS is paid for (MN5)', async () => {
    form({ expectedLast4: '4821' });
    await sendCodeTo('9876512345');

    expect(screen.getByRole('alert').textContent).toBe('This invitation is for the number ending 4821. Enter that number.');
    expect(fb.signInWithPhoneNumber).not.toHaveBeenCalled();
  });

  it('asks for a country only when there is a choice', async () => {
    const { unmount } = form();
    expect(screen.queryByLabelText('Country')).toBeNull();
    unmount();

    form({ callingCodes: ['91', '971'] });
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: '971' } });
    await sendCodeTo('501234567');
    expect(fb.signInWithPhoneNumber.mock.calls[0]?.[1]).toBe('+971501234567');
  });

  it('two presses send one code', async () => {
    form();
    fireEvent.change(screen.getByLabelText('Mobile number'), { target: { value: '9876544821' } });
    const send = screen.getByRole('button', { name: 'Send code' });
    await act(async () => { fireEvent.click(send); fireEvent.click(send); });
    expect(fb.signInWithPhoneNumber).toHaveBeenCalledTimes(1);
  });

  it('gives up a send that never answers (its picture test was closed), and can send again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let late!: (sent: unknown) => void;
    fb.signInWithPhoneNumber.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    form();
    await sendCodeTo('9876544821');
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS); });
    expect(screen.getByRole('alert').textContent).toMatch(/taking too long/i);
    expect(fb.verifiers[0]!.cleared).toBe(true);
    // An answer after that changes nothing.
    await act(async () => { late({ confirm: fb.confirm }); });
    expect(screen.queryByLabelText('Code from the SMS')).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send code' })); });
    expect(code()).toBeTruthy();
    expect(fb.verifiers).toHaveLength(2);
  });

  it.each([
    ['auth/invalid-phone-number', /not a valid mobile number/i],
    ['auth/too-many-requests', /too many tries/i],
    ['auth/quota-exceeded', /cannot send more codes right now/i],
    ['auth/captcha-check-failed', /security check failed/i],
    ['auth/operation-not-allowed', /cannot send a code to this number/i],
    ['auth/network-request-failed', /check your internet/i],
    ['auth/something-new', /could not send the code/i],
  ])('%s is said in plain words', async (firebaseCode, words) => {
    fb.signInWithPhoneNumber.mockRejectedValue(authError(firebaseCode));
    form();
    await sendCodeTo('9876544821');
    expect(screen.getByRole('alert').textContent).toMatch(words);
    expect(screen.getByRole('alert').textContent).not.toContain('Firebase');
  });
});

describe('the reCAPTCHA', () => {
  it('is made once, reused for "Send again", and cleared on leaving', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const { unmount } = form();
    expect(fb.verifiers).toHaveLength(0);
    await sendCodeTo('9876544821');
    act(() => { vi.advanceTimersByTime(30_000); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send again' })); });
    expect(fb.signInWithPhoneNumber).toHaveBeenCalledTimes(2);
    expect(fb.verifiers).toHaveLength(1);

    unmount();
    expect(fb.verifiers[0]?.cleared).toBe(true);
  });

  it('is replaced after an error, in a new element', async () => {
    fb.signInWithPhoneNumber.mockRejectedValueOnce(authError('auth/captcha-check-failed'));
    form();
    await sendCodeTo('9876544821');
    expect(fb.verifiers[0]?.cleared).toBe(true);

    await sendCodeTo('9876544821');
    expect(fb.verifiers).toHaveLength(2);
    expect(fb.verifiers[1]?.element).not.toBe(fb.verifiers[0]?.element);
    expect(code()).toBeTruthy();
  });
});

describe('the code step', () => {
  it('is one field a phone can fill in from the SMS', async () => {
    form();
    await sendCodeTo('9876544821');
    expect(code().getAttribute('autocomplete')).toBe('one-time-code');
    expect(code().getAttribute('inputmode')).toBe('numeric');
  });

  it('goes by itself at six digits, once', async () => {
    form();
    await sendCodeTo('9876544821');
    await enterCode('12345');
    expect(onCode).not.toHaveBeenCalled();
    await enterCode('123456');
    expect(onCode).toHaveBeenCalledTimes(1);
    expect(fb.confirm).toHaveBeenCalledWith('123456');
  });

  it.each(['123 456', '123456 is your code.', 'Your code: 123456'])('takes a pasted "%s"', async (pasted) => {
    form();
    await sendCodeTo('9876544821');
    await enterCode(pasted);
    expect(fb.confirm).toHaveBeenCalledWith('123456');
  });

  it('a wrong code empties the field, says so and puts the cursor back', async () => {
    fb.confirm.mockRejectedValueOnce(authError('auth/invalid-verification-code'));
    form();
    await sendCodeTo('9876544821');
    await enterCode('000000');
    expect(screen.getByRole('alert').textContent).toMatch(/code is not right/i);
    expect(code().value).toBe('');
    expect(document.activeElement).toBe(code());

    await enterCode('123456');
    expect(fb.confirm).toHaveBeenLastCalledWith('123456');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an expired code says to send a new one', async () => {
    fb.confirm.mockRejectedValueOnce(authError('auth/code-expired'));
    form();
    await sendCodeTo('9876544821');
    await enterCode('123456');
    expect(screen.getByRole('alert').textContent).toMatch(/expired. Send a new one/i);
  });

  it('keeps the code when the connection was lost, so the button can try it again', async () => {
    fb.confirm.mockRejectedValueOnce(authError('auth/network-request-failed'));
    form();
    await sendCodeTo('9876544821');
    await enterCode('123456');
    expect(code().value).toBe('123456');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Sign in' })); });
    expect(fb.confirm).toHaveBeenCalledTimes(2);
  });

  it('counts down to "Send again" and tells a screen reader twice, not every second', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    form();
    await sendCodeTo('9876544821');
    expect(screen.getByText(/again in 30 s/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('We sent a code by SMS.');
    act(() => { vi.advanceTimersByTime(29_000); });
    expect(screen.getByText(/again in 1 s/)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('We sent a code by SMS.');
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByRole('button', { name: 'Send again' })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('You can send the code again now.');
  });

  it('"Change" goes back to the number, still there to correct', async () => {
    form();
    await sendCodeTo('9876544821');
    fireEvent.click(screen.getByRole('button', { name: 'Change number' }));
    expect((screen.getByLabelText('Mobile number') as HTMLInputElement).value).toBe('9876544821');
  });
});

it('is closed to autocapture: the number is on screen throughout (MN11)', () => {
  form();
  expect(screen.getByLabelText('Mobile number').closest('.ph-no-capture')).toBeTruthy();
});
