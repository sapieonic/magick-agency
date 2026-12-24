import { createRef, useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { PasswordInput } from '../../src/components/PasswordInput';

function Form({ onSubmit = () => {} }: { onSubmit?: () => void }) {
  const [value, setValue] = useState('');
  return (
    <form onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
      <label htmlFor="pw">Password</label>
      <PasswordInput
        id="pw"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        autoComplete="current-password"
        placeholder="Enter password"
        minLength={12}
        required
      />
    </form>
  );
}

const field = () => screen.getByLabelText('Password') as HTMLInputElement;

describe('PasswordInput', () => {
  it('starts hidden; the eye shows it, then hides it, naming what the next press does', () => {
    render(<Form />);
    expect(field().type).toBe('password');
    expect(screen.queryByRole('button', { name: 'Hide password' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(field().type).toBe('text');
    expect(screen.queryByRole('button', { name: 'Show password' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(field().type).toBe('password');
  });

  it('keeps the same field and what was typed in it', () => {
    render(<Form />);
    const before = field();
    fireEvent.change(before, { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(field()).toBe(before);
    expect(field().value).toBe('hunter2');
  });

  it('does not submit the form', () => {
    const onSubmit = vi.fn();
    render(<Form onSubmit={onSubmit} />);
    const eye = screen.getByRole('button', { name: 'Show password' }) as HTMLButtonElement;
    expect(eye.type).toBe('button');
    fireEvent.click(eye);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('leaves focus in the field on a mouse press, and stays a Tab stop', () => {
    render(<Form />);
    const eye = screen.getByRole('button', { name: 'Show password' });
    // A browser moves focus on mousedown unless it is prevented.
    const press = createEvent.mouseDown(eye);
    fireEvent(eye, press);
    expect(press.defaultPrevented).toBe(true);
    expect(eye.tabIndex).toBe(0);
  });

  it('is hidden again when it is mounted again', () => {
    const view = render(<Form />);
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    view.unmount();
    render(<Form />);
    expect(field().type).toBe('password');
  });

  it('passes the caller’s attributes and ref to the field, shown or not', () => {
    render(<Form />);
    const check = () => {
      expect(field().getAttribute('autocomplete')).toBe('current-password');
      expect(field().placeholder).toBe('Enter password');
      expect(field().minLength).toBe(12);
      expect(field().required).toBe(true);
    };
    check();
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    check();

    const ref = createRef<HTMLInputElement>();
    render(<PasswordInput id="other" ref={ref} />);
    expect(ref.current?.id).toBe('other');
  });

  it('switches off the field and its eye together', () => {
    render(<PasswordInput aria-label="Off" disabled />);
    expect((screen.getByLabelText('Off') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Show password' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps a shown password away from the browser’s spelling check', () => {
    render(<Form />);
    fireEvent.click(screen.getByRole('button', { name: 'Show password' }));
    expect(field().getAttribute('spellcheck')).toBe('false');
  });
});
