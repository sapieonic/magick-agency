import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ChoicePrompt } from '../../../components/campaign-setup';

/** Two settings that cannot be combined, asked where it happens (PD4), heard once. */

afterEach(cleanup);

function renderPrompt() {
  const onAccept = vi.fn();
  const onDecline = vi.fn();
  render(
    <ChoicePrompt
      text="Predictive needs a shared list: any free agent may take any customer."
      acceptLabel="Use a shared list"
      declineLabel="Keep Power"
      onAccept={onAccept}
      onDecline={onDecline}
      testId="prompt"
    />,
  );
  return { onAccept, onDecline };
}

describe('ChoicePrompt', () => {
  it('is a group named by its sentence, said once: not also a live region nor a repeated label', () => {
    renderPrompt();
    const group = screen.getByRole('group', { name: 'Predictive needs a shared list: any free agent may take any customer.' });
    expect(group.getAttribute('aria-label')).toBeNull();
    const text = screen.getByText('Predictive needs a shared list: any free agent may take any customer.');
    expect(group.getAttribute('aria-labelledby')).toBe(text.id);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('puts the focus on the first button and brings the prompt into view', () => {
    const scrolled: Element[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function scroll(this: Element) { scrolled.push(this); };
    try {
      renderPrompt();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Use a shared list' }));
      expect(scrolled).toContain(screen.getByTestId('prompt'));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it('answers each button', () => {
    const { onAccept, onDecline } = renderPrompt();
    fireEvent.click(screen.getByRole('button', { name: 'Use a shared list' }));
    fireEvent.click(screen.getByRole('button', { name: 'Keep Power' }));
    expect(onAccept).toHaveBeenCalledTimes(1);
    expect(onDecline).toHaveBeenCalledTimes(1);
  });
});
