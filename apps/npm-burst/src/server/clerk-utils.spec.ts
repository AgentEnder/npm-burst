import { createClerkClient } from '@clerk/backend';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from './env';
import { getUserGitHubOauthAccess } from './clerk-utils';

vi.mock('@clerk/backend', () => ({
  createClerkClient: vi.fn(),
}));

const getUser = vi.fn();
const getUserOauthAccessToken = vi.fn();
const env = { CLERK_SECRET_KEY: 'sk_test' } as Env;

describe('getUserGitHubOauthAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(createClerkClient).mockReturnValue({
      users: { getUser, getUserOauthAccessToken },
    } as never);
  });

  it('does not request a token if the user has not linked GitHub', async () => {
    getUser.mockResolvedValue({ externalAccounts: [] });

    await expect(getUserGitHubOauthAccess('user_123', env)).resolves.toBeNull();
    expect(getUserOauthAccessToken).not.toHaveBeenCalled();
  });

  it('requests a token when the user has linked GitHub', async () => {
    getUser.mockResolvedValue({
      externalAccounts: [{ provider: 'oauth_github' }],
    });
    getUserOauthAccessToken.mockResolvedValue({
      data: [{ token: 'github-token', scopes: ['public_repo'] }],
    });

    await expect(getUserGitHubOauthAccess('user_123', env)).resolves.toEqual({
      token: 'github-token',
      scopes: ['public_repo'],
    });
    expect(getUserOauthAccessToken).toHaveBeenCalledWith('user_123', 'github');
  });
});
