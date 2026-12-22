import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ErasureDncChoice } from '../../src/components/ErasureDncChoice';

afterEach(cleanup);

function Harness() {
  const [checked, setChecked] = useState(true);
  return <ErasureDncChoice checked={checked} onChange={setChecked} />;
}

describe('ErasureDncChoice (docs/security.md SEC113)', () => {
  it('describes the box with what each state does, and claims no unblocking of a number already listed', () => {
    render(<Harness />);
    const box = screen.getByRole('checkbox', { name: 'Also add this number to Do Not Call' });
    const said = () => document.getElementById(box.getAttribute('aria-describedby')!)?.textContent;

    expect(said()).toBe('The number will not be called again. This block cannot be removed later.');
    fireEvent.click(box);
    expect(said()).toBe(
      'Only the data is deleted. The number can be called again if it is uploaded in a future list, unless it is already on the Do Not Call list.');
  });
});
