import { describe, expect, it, vi } from 'vitest';
import type { FastifyReply } from 'fastify';
import { orNameTaken } from '../../../src/api/routes/agency-campaigns/guards.js';

const pgError = (code: string, constraint?: string) => Object.assign(new Error(code), { code, constraint });
function fakeReply() {
  const reply = { code: vi.fn(), send: vi.fn() };
  reply.code.mockReturnValue(reply);
  reply.send.mockReturnValue(reply);
  return reply;
}

describe('orNameTaken', () => {
  it('runs a write that was ended by a deadlock once more', async () => {
    const write = vi.fn().mockRejectedValueOnce(pgError('40P01')).mockResolvedValueOnce({ id: 'c1' });
    expect(await orNameTaken(fakeReply() as unknown as FastifyReply, 'Diwali', write)).toEqual({ id: 'c1' });
    expect(write).toHaveBeenCalledTimes(2);
  });

  it('answers 409 when the second run finds the name taken', async () => {
    const reply = fakeReply();
    const write = vi.fn().mockRejectedValueOnce(pgError('40P01')).mockRejectedValueOnce(pgError('23505', 'uq_agency_campaigns_name'));
    expect(await orNameTaken(reply as unknown as FastifyReply, 'Diwali', write)).toBeNull();
    expect(reply.code).toHaveBeenCalledWith(409);
  });

  it('gives up after a second deadlock, and passes on any other error at once', async () => {
    const stuck = vi.fn().mockRejectedValue(pgError('40P01'));
    await expect(orNameTaken(fakeReply() as unknown as FastifyReply, 'Diwali', stuck)).rejects.toMatchObject({ code: '40P01' });
    expect(stuck).toHaveBeenCalledTimes(2);
    const other = vi.fn().mockRejectedValue(pgError('23505', 'another_index'));
    await expect(orNameTaken(fakeReply() as unknown as FastifyReply, 'Diwali', other)).rejects.toMatchObject({ code: '23505' });
    expect(other).toHaveBeenCalledTimes(1);
  });
});
