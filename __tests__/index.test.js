import { jest, describe, beforeEach, test, expect } from '@jest/globals';
import * as core from '../__fixtures__/core.js';
import * as github from '../__fixtures__/github.js';

jest.unstable_mockModule('@actions/core', () => core);
jest.unstable_mockModule('@actions/github', () => github);

const { run } = await import('../src/index.js');

describe('run', () => {
  const mockOctokit = {
    graphql: jest.fn(),
    rest: {
      pulls: {
        merge: jest.fn(),
        list: jest.fn(),
        get: jest.fn(),
        listCommits: jest.fn(),
        listReviews: jest.fn(),
        createReview: jest.fn(),
        updateBranch: jest.fn()
      },
      repos: {
        getCombinedStatusForRef: jest.fn(),
        get: jest.fn(),
        getBranch: jest.fn(),
        getBranchRules: jest.fn()
      },
      checks: {
        listForRef: jest.fn()
      },
      actions: {
        listWorkflowRunsForRepo: jest.fn()
      }
    }
  };

  // Default input values
  const defaultInputs = {
    'token': 'direct-token',
    'minimum-age-of-pr': '3',
    'blackout-periods': '',
    'ignored-dependencies': '',
    'ignored-versions': '',
    'semver-filter': '',
    'merge-method': 'merge',
    'retry-delay-ms': '20',
    'auto-approve': 'false',
  };

  beforeEach(() => {
    jest.clearAllMocks();

    // Set up GitHub context and octokit
    github.context.repo = { owner: 'owner', repo: 'repo' };
    github.context.ref = 'refs/heads/main';
    github.getOctokit.mockReturnValue(mockOctokit);

    // Set up default input values
    core.getInput.mockImplementation(name => defaultInputs[name] || '');
    core.summary.addHeading.mockReturnThis();
    core.summary.addRaw.mockReturnThis();
    core.summary.write.mockResolvedValue(undefined);
    
    // Set up the mock PR data
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump lodash from 4.17.20 to 4.17.21',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(), // 4 days old
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean'
        }
      ]
    });

    // Mock the detailed PR response
    mockOctokit.rest.pulls.get.mockResolvedValue({
      data: {
        mergeable: true,
        mergeable_state: 'clean'
      }
    });

    // Mock the commits list
    mockOctokit.rest.pulls.listCommits.mockResolvedValue({
      data: [
        {
          sha: 'abc123',
          author: { login: 'dependabot[bot]' },
          committer: { login: 'dependabot[bot]' }
        }
      ]
    });

    // Mock the status checks
    mockOctokit.rest.repos.getCombinedStatusForRef.mockResolvedValue({
      data: { state: 'success' }
    });

    // Mock the PR reviews
    mockOctokit.rest.pulls.listReviews.mockResolvedValue({
      data: []
    });
    
    // Mock the repository data for default branch check
    mockOctokit.rest.repos.get.mockResolvedValue({
      data: { default_branch: 'main' }
    });
    mockOctokit.rest.repos.getBranch.mockResolvedValue({
      data: { protection: { required_status_checks: { contexts: [], checks: [] } } }
    });
    mockOctokit.rest.repos.getBranchRules.mockResolvedValue({ data: [] });
    
    mockOctokit.rest.pulls.merge.mockResolvedValue({ data: { merged: true } });
    mockOctokit.rest.pulls.updateBranch.mockResolvedValue({});
    mockOctokit.graphql.mockResolvedValue({
      updatePullRequestBranch: { pullRequest: { headRefOid: 'rebased123' } }
    });
    mockOctokit.rest.checks.listForRef.mockResolvedValue({ data: { check_runs: [] } });
    mockOctokit.rest.actions.listWorkflowRunsForRepo.mockImplementation(async ({ check_suite_id }) => ({
      data: { workflow_runs: [{ check_suite_id, event: 'pull_request' }] }
    }));
  });

  test('handles direct token value', async () => {
    // Override the default token value
    core.getInput.mockImplementation(name => {
      if (name === 'token') return 'direct-token';
      return defaultInputs[name] || '';
    });

    await run();
    
    expect(github.getOctokit).toHaveBeenCalledWith('direct-token');
  });

  test('handles token from environment variable', async () => {
    // Override the default token value to use environment variable
    core.getInput.mockImplementation(name => {
      if (name === 'token') return '$ENV_TOKEN';
      return defaultInputs[name] || '';
    });
    
    // Mock the environment variable
    const originalEnv = process.env;
    process.env = { ...originalEnv, ENV_TOKEN: 'token-from-env' };
    
    await run();
    
    expect(github.getOctokit).toHaveBeenCalledWith('token-from-env');
    
    // Restore environment
    process.env = originalEnv;
  });

  test('throws error when token is missing', async () => {
    // Override the token value to be empty
    core.getInput.mockImplementation(name => {
      if (name === 'token') return '';
      return defaultInputs[name] || '';
    });
    
    await run();
    
    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('GitHub token not provided')
    );
  });

  test('should exit early and return 0 if in blackout period', async () => {
    // Set a blackout period that includes the current time
    const now = new Date();
    const startTime = new Date(now);
    startTime.setHours(now.getHours() - 1);
    const endTime = new Date(now);
    endTime.setHours(now.getHours() + 1);
    
    const blackoutPeriod = `${startTime.toISOString()}/${endTime.toISOString()}`;
    
    // Override the blackout periods input
    core.getInput.mockImplementation(name => {
      if (name === 'blackout-periods') return blackoutPeriod;
      return defaultInputs[name] || '';
    });
    
    const result = await run();
    
    expect(mockOctokit.rest.pulls.list).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('blackout period'));

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
  });

  test('should exit early and return 0 if not running from default branch', async () => {
    // Set context to a different branch (e.g., feature branch)
    github.context.ref = 'refs/heads/feature-branch';
    
    const result = await run();
    
    expect(mockOctokit.rest.repos.get).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo'
    });
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Action is not running from the default branch (main). Current ref: refs/heads/feature-branch. Skipping execution for security reasons.')
    );
    expect(mockOctokit.rest.pulls.list).not.toHaveBeenCalled();

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);

    // Reset context for other tests
    github.context.ref = 'refs/heads/main';
  });

  test('should exit early and return 0 if default branch check fails', async () => {
    // Make repos.get throw an error
    mockOctokit.rest.repos.get.mockRejectedValue(new Error('API Error'));
    
    const result = await run();
    
    expect(mockOctokit.rest.repos.get).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo'
    });
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('Failed to verify default branch: API Error. Skipping execution for security reasons.')
    );
    expect(mockOctokit.rest.pulls.list).not.toHaveBeenCalled();

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);

    // Reset repos.get mock for other tests
    mockOctokit.rest.repos.get.mockResolvedValue({
      data: { default_branch: 'main' }
    });
  });

  test('should proceed when running from default branch', async () => {
    // Ensure we're on the default branch
    github.context.ref = 'refs/heads/main';
    
    await run();
    
    expect(mockOctokit.rest.repos.get).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo'
    });
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('Action is running from the default branch (main). Proceeding with execution.')
    );
    expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
  });
  
  test('should exit early and return 0 if no pull requests found', async () => {
    // Override the pull requests list to return empty
    mockOctokit.rest.pulls.list.mockResolvedValue({ data: [] });
    
    const result = await run();
    
    expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('No eligible pull requests found'));

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
  });
  
  test('should filter out pull requests based on filters', async () => {
    // Setup mocks to correctly pass through findMergeablePRs
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump lodash from 4.17.20 to 4.17.21',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(), // 4 days old
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean'
        }
      ]
    });
    
    // Override the ignored-dependencies input
    core.getInput.mockImplementation(name => {
      if (name === 'ignored-dependencies') return 'lodash';
      return defaultInputs[name] || '';
    });
    
    const result = await run();
    
    expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
    expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('No pull requests passed the filters'));

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
  });
  
  test('should attempt to merge eligible pull requests', async () => {
    // Setup mocks to correctly pass through findMergeablePRs
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump axios from 0.21.0 to 0.21.1',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean'
        }
      ]
    });
    
    const result = await run();
    
    expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith({
      owner: 'owner',
      repo: 'repo',
      pull_number: 1,
      merge_method: 'merge'
    });
    expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Successfully merged PR #1'));

    expect(result).toBe(1);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 1);
  });
  
  test('should fail the action when merging is rejected due to missing permissions', async () => {
    // Setup mocks to correctly pass through findMergeablePRs
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump axios from 0.21.0 to 0.21.1',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean'
        }
      ]
    });
    
    // Make the merge function throw an error
    const message = 'Refusing to update workflow without workflows permission';
    mockOctokit.rest.pulls.merge.mockRejectedValue(Object.assign(new Error(message), { status: 403 }));
    
    const result = await run();
    
    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalled();
    expect(core.setFailed).toHaveBeenCalledWith(`Failed to merge PR #1: ${message}`);
    expect(core.summary.addRaw).toHaveBeenCalledWith(expect.stringContaining(`Merge failed: ${message}`));
    expect(core.summary.write).toHaveBeenCalled();

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
  });

  test.each([
    ['initial attempt', false, { merged: false, message: 'Merge rejected' }, 'Merge rejected'],
    ['retry', true, { merged: false, message: 'Merge rejected' }, 'Merge rejected'],
    ['response without a message', false, { merged: false }, 'GitHub did not confirm the merge']
  ])('should fail on an unsuccessful merge response: %s', async (_name, retry, data, message) => {
    if (retry) {
      mockOctokit.rest.pulls.merge.mockRejectedValueOnce(new Error('Base branch was modified'));
    }
    mockOctokit.rest.pulls.merge.mockResolvedValue({ data });

    expect(await run()).toBe(0);

    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(core.setFailed).toHaveBeenCalledWith(`Failed to merge PR #1: ${message}`);
    expect(core.info).not.toHaveBeenCalledWith(expect.stringContaining('Successfully merged'));
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
    expect(core.summary.addRaw).toHaveBeenCalledWith(expect.stringContaining(`Merge failed: ${message}`));
    expect(core.summary.write).toHaveBeenCalled();
  });

  test('should fail the action when the merge retry throws', async () => {
    mockOctokit.rest.pulls.merge
      .mockRejectedValueOnce(new Error('Base branch was modified'))
      .mockRejectedValueOnce(new Error('Resource not accessible by integration'));

    expect(await run()).toBe(0);

    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(2);
    expect(core.setFailed).toHaveBeenCalledWith('Failed to merge PR #1: Resource not accessible by integration');
    expect(core.summary.write).toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
  });
  
  test('should fail if token is not found', async () => {
    // Override the token value to use a non-existent environment variable
    core.getInput.mockImplementation(name => {
      if (name === 'token') return '$NONEXISTENT_TOKEN';
      return defaultInputs[name] || '';
    });
    
    // Save original env and create a new empty env
    const originalEnv = process.env;
    process.env = {};
    
    await run();
    
    // The error should be captured in the catch block and passed to setFailed
    expect(core.setFailed).toHaveBeenCalledWith(
      expect.stringContaining('GitHub token not provided or found in environment variable')
    );
    
    // Restore environment
    process.env = originalEnv;
  });
  
  test('should warn when merge queue is required but method is not merge', async () => {
    // Setup mocks to correctly pass through findMergeablePRs
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump axios from 0.21.0 to 0.21.1',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean'
        }
      ]
    });
    
    // Override the merge method to use squash
    core.getInput.mockImplementation(name => {
      if (name === 'merge-method') return 'squash';
      return defaultInputs[name] || '';
    });
    
    // Make the merge function throw an error that looks like a merge queue error
    mockOctokit.rest.pulls.merge.mockRejectedValue({
      status: 405,
      message: 'Pull request requires merge queue'
    });
    
    const result = await run();
    
    // Should detect merge queue error and warn about it
    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalled();
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('may require a merge queue, but merge method is set to'));
    expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('change the \'merge-method\' input to \'merge\''));

    expect(result).toBe(0);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
  });
  
  describe('Multi-dependency PR handling', () => {
    test('should attempt to merge eligible multi-dependency pull requests', async () => {
      // Setup mock for a multi-dependency PR
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          { 
            number: 42, 
            title: 'Bump multiple dependencies',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'multi123' },
            mergeable: true,
            mergeable_state: 'clean',
            // Add dependencyInfoList to simulate multi-dependency PR
            dependencyInfoList: [
              {
                name: 'express',
                fromVersion: '4.17.1',
                toVersion: '4.17.2',
                semverChange: 'patch'
              },
              {
                name: 'morgan',
                fromVersion: '1.10.0',
                toVersion: '1.10.1',
                semverChange: 'patch'
              }
            ]
          }
        ]
      });
      
      const result = await run();
      
      expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        pull_number: 42,
        merge_method: 'merge'
      });
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Successfully merged PR #42'));

      expect(result).toBe(1);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 1);
    });
    
    test('should filter out multi-dependency PRs if any dependency is in ignored dependencies list', async () => {
      // Setup mock for a multi-dependency PR
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          { 
            number: 43, 
            title: 'Bump multiple dependencies with ignored dependency',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'multi456' },
            mergeable: true,
            mergeable_state: 'clean',
            dependencyInfoList: [
              {
                name: 'express',
                fromVersion: '4.17.1',
                toVersion: '4.17.2',
                semverChange: 'patch'
              },
              {
                name: 'morgan', // This one will be ignored
                fromVersion: '1.10.0',
                toVersion: '1.10.1',
                semverChange: 'patch'
              }
            ]
          }
        ]
      });
      
      // Override the ignored-dependencies input
      core.getInput.mockImplementation(name => {
        if (name === 'ignored-dependencies') return 'morgan';
        return defaultInputs[name] || '';
      });
      
      const result = await run();
      
      expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('No pull requests passed the filters'));

      expect(result).toBe(0);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
    });
    
    test('should filter out multi-dependency PRs if any dependency version is in ignored versions list', async () => {
      // Setup mock for a multi-dependency PR
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          { 
            number: 44, 
            title: 'Bump multiple dependencies with ignored version',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'multi789' },
            mergeable: true,
            mergeable_state: 'clean',
            dependencyInfoList: [
              {
                name: 'express',
                fromVersion: '4.17.1',
                toVersion: '4.17.2',
                semverChange: 'patch'
              },
              {
                name: 'axios',
                fromVersion: '0.21.0',
                toVersion: '0.22.0', // This version will be ignored
                semverChange: 'minor'
              }
            ]
          }
        ]
      });
      
      // Override the ignored-versions input
      core.getInput.mockImplementation(name => {
        if (name === 'ignored-versions') return 'axios@0.22.0';
        return defaultInputs[name] || '';
      });
      
      const result = await run();
      
      expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('No pull requests passed the filters'));

      expect(result).toBe(0);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
    });
    
    test('should filter out multi-dependency PRs if any dependency has a semver level not in the filter', async () => {
      // Setup mock for a multi-dependency PR with mixed semver changes
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          { 
            number: 45, 
            title: 'Bump multiple dependencies with major change',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'multiABC' },
            mergeable: true,
            mergeable_state: 'clean',
            dependencyInfoList: [
              {
                name: 'express',
                fromVersion: '4.17.1',
                toVersion: '4.17.2',
                semverChange: 'patch'
              },
              {
                name: 'react',
                fromVersion: '17.0.2',
                toVersion: '18.0.0',
                semverChange: 'major' // This will be filtered out
              }
            ]
          }
        ]
      });
      
      // Override the semver-filter input
      core.getInput.mockImplementation(name => {
        if (name === 'semver-filter') return 'patch,minor';
        return defaultInputs[name] || '';
      });
      
      const result = await run();
      
      expect(mockOctokit.rest.pulls.list).toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('No pull requests passed the filters'));

      expect(result).toBe(0);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 0);
    });
    
    test('should correctly process workflow summary', async () => {
      // Only allow patch updates
      core.getInput.mockImplementation(name => {
        if (name === 'semver-filter') return 'patch';
        return defaultInputs[name] || '';
      });
      
      // Set up mock PRs with one that should be filtered out
      mockOctokit.rest.pulls.list.mockResolvedValueOnce({
        data: [
          { 
            number: 1, 
            title: 'Bump lodash from 4.17.20 to 4.17.21',
            user: { login: 'dependabot[bot]' },
            html_url: 'https://github.com/owner/repo/pull/1',
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(), // 4 days old
            head: { sha: 'abc123' }
          }
        ]
      });
      
      // Configure for eligible PRs
      mockOctokit.rest.pulls.get.mockImplementation(({ pull_number }) => {
        return {
          data: {
            number: pull_number,
            mergeable: true
          }
        };
      });
      
      const result = await run();
      
      // Verify the summary was handled properly - should check for successful execution, not specific content
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith(
        expect.objectContaining({
          pull_number: 1
        })
      );

      expect(result).toBe(1);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 1);

      // Clean up environment
      delete process.env.GITHUB_STEP_SUMMARY;
    });
    
  test('should re-verify and retry PR merge when base branch is modified', async () => {
    // Setup mocks for multiple PRs
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump axios from 0.21.0 to 0.21.1',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'abc123' }
        },
        { 
          number: 2, 
          title: 'Bump lodash from 4.17.20 to 4.17.21',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'def456' }
        }
      ]
    });
    
    // Both PRs are initially mergeable
    mockOctokit.rest.pulls.get.mockImplementation(({ pull_number }) => {
      return {
        data: {
          number: pull_number,
          mergeable: true
        }
      };
    });
    
    let mergeCallCount = 0;
    mockOctokit.rest.pulls.merge.mockImplementation(({ pull_number }) => {
      mergeCallCount++;
      
      if (pull_number === 1) {
        // First PR merges successfully
        return Promise.resolve({ data: { merged: true } });
      } else if (pull_number === 2) {
        if (mergeCallCount === 2) {
          // First attempt at PR #2 fails with base branch modified error
          throw new Error('Base branch was modified. Review and try the merge again.');
        } else {
          // Retry succeeds
          return Promise.resolve({ data: { merged: true } });
        }
      }
    });
    
    const result = await run();
    
    // Should merge both PRs (PR #1 on first try, PR #2 on retry)
    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(3); // PR #1 once, PR #2 twice (fail + retry)
    
    // Should log the retry attempt
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('PR #2 failed due to base branch modification. Re-verifying mergeability and retrying...')
    );
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('Retrying merge for PR #2 after re-verification')
    );
    expect(core.info).toHaveBeenCalledWith(
      expect.stringContaining('Successfully merged PR #2 on retry')
    );

    expect(result).toBe(2);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 2);
    expect(core.setFailed).not.toHaveBeenCalled();
  });
  
  test('should skip PR that becomes non-mergeable after base branch modification', async () => {
    // Setup mocks for multiple PRs
    mockOctokit.rest.pulls.list.mockResolvedValue({
      data: [
        { 
          number: 1, 
          title: 'Bump axios from 0.21.0 to 0.21.1',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'abc123' }
        },
        { 
          number: 2, 
          title: 'Bump lodash from 4.17.20 to 4.17.21',
          user: { login: 'dependabot[bot]' },
          created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
          head: { sha: 'def456' }
        }
      ]
    });
    
    let reVerifyCallCount = 0;
    mockOctokit.rest.pulls.get.mockImplementation(({ pull_number }) => {
      if (pull_number === 1) {
        return {
          data: {
            number: 1,
            mergeable: true
          }
        };
      } else if (pull_number === 2) {
        // For PR #2, check if this is a re-verification call (after error)
        // We can track this by counting calls after we've triggered the error
        const isReVerificationCall = reVerifyCallCount > 0;
        if (isReVerificationCall) {
          return {
            data: {
              number: 2,
              mergeable: false // Not mergeable on re-verification
            }
          };
        } else {
          return {
            data: {
              number: 2,
              mergeable: true // Initially mergeable
            }
          };
        }
      }
    });
    
    mockOctokit.rest.pulls.merge.mockImplementation(({ pull_number }) => {
      if (pull_number === 1) {
        return Promise.resolve({ data: { merged: true } });
      } else if (pull_number === 2) {
        reVerifyCallCount++; // Track that we're about to trigger re-verification
        throw new Error('Base branch was modified. Review and try the merge again.');
      }
    });
    
    const result = await run();
    
    // Should merge PR #1 successfully, attempt PR #2 once (which fails and doesn't retry due to non-mergeable state)
    expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(2);
    
    // Should log the base branch modification and that PR becomes non-mergeable
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('PR #2 failed due to base branch modification. Re-verifying mergeability and retrying...')
    );
    expect(core.warning).toHaveBeenCalledWith(
      expect.stringContaining('PR #2 is no longer mergeable after base branch modification. Skipping.')
    );

    expect(result).toBe(1);
    expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 1);
    expect(core.setFailed).not.toHaveBeenCalled();
  });
  });

  describe('Per-PR mergeability re-check before merge', () => {
    const twoPRs = [
      {
        number: 1,
        title: 'Bump axios from 0.21.0 to 0.21.1',
        user: { login: 'dependabot[bot]' },
        created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
        head: { sha: 'abc123' }
      },
      {
        number: 2,
        title: 'Bump lodash from 4.17.20 to 4.17.21',
        user: { login: 'dependabot[bot]' },
        created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
        head: { sha: 'def456' }
      }
    ];

    beforeEach(() => {
      mockOctokit.rest.pulls.list.mockResolvedValue({ data: twoPRs });
    });

    test('should skip second PR when it becomes non-mergeable between scan and merge', async () => {
      // Initial scan: both PRs show as mergeable (findMergeablePRs calls gets.get twice)
      // Before merging PR #2: fresh check shows mergeable:false (e.g. after PR #1 merge rebased it)
      let getCallCount = 0;
      mockOctokit.rest.pulls.get.mockImplementation(({ pull_number }) => {
        getCallCount++;
        if (pull_number === 1) {
          return { data: { mergeable: true, mergeable_state: 'clean', head: { sha: 'abc123' } } };
        }
        // PR #2: first call (during scan) returns mergeable, subsequent call (pre-merge re-check) returns false
        const isRescan = getCallCount > 2;
        return {
          data: {
            mergeable: !isRescan,
            mergeable_state: isRescan ? 'dirty' : 'clean',
            head: { sha: 'def456' }
          }
        };
      });

      const result = await run();

      // PR #1 merged, PR #2 skipped
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith(expect.objectContaining({ pull_number: 1 }));
      expect(result).toBe(1);
    });

    test('should trigger update-branch for second PR when it becomes behind between scan and merge', async () => {
      core.getInput.mockImplementation(name => {
        if (name === 'update-branch-before-merge') return 'true';
        return defaultInputs[name] || '';
      });

      let secondPRReads = 0;
      mockOctokit.rest.pulls.get.mockImplementation(({ pull_number }) => {
        if (pull_number === 1) {
          return { data: { mergeable: true, mergeable_state: 'clean', head: { sha: 'abc123' } } };
        }
        secondPRReads++;
        return {
          data: {
            node_id: 'PR_2',
            mergeable: true,
            base: { ref: 'main', sha: 'base123' },
            mergeable_state: secondPRReads === 2 ? 'behind' : 'clean',
            head: { sha: secondPRReads > 2 ? 'rebased456' : 'def456' }
          }
        };
      });

      // After branch update, checks pass and PR is mergeable
      mockOctokit.rest.checks.listForRef.mockResolvedValue({ data: { check_runs: [] } });

      const result = await run();

      expect(mockOctokit.graphql).toHaveBeenCalledWith(
        expect.any(String),
        { pullRequestId: 'PR_2', expectedHeadOid: 'def456' }
      );
      expect(result).toBe(2);
    });
  });

  describe('Number of merged PRs functionality', () => {
    test('should return 1 and set output to 1 when one PR is successfully merged', async () => {
      // Setup mocks with a single mergeable PR
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          {
            number: 1,
            title: 'Bump axios from 0.21.0 to 0.21.1',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean'
          }
        ]
      });

      const result = await run();

      expect(result).toBe(1);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 1);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
    });

    test('should return 3 and set output to 3 when three PRs are successfully merged', async () => {
      // Setup mocks with three mergeable PRs
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          {
            number: 1,
            title: 'Bump axios from 0.21.0 to 0.21.1',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean'
          },
          {
            number: 2,
            title: 'Bump express from 4.17.1 to 4.17.2',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'def456' },
            mergeable: true,
            mergeable_state: 'clean'
          },
          {
            number: 3,
            title: 'Bump morgan from 1.10.0 to 1.10.1',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'ghi789' },
            mergeable: true,
            mergeable_state: 'clean'
          }
        ]
      });

      const result = await run();

      expect(result).toBe(3);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 3);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(3);
    });

    test('should return 2 and set output to 2 when two PRs are merged and one fails', async () => {
      // Setup mocks with three PRs
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          {
            number: 1,
            title: 'Bump axios from 0.21.0 to 0.21.1',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean'
          },
          {
            number: 2,
            title: 'Bump express from 4.17.1 to 4.17.2',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'def456' },
            mergeable: true,
            mergeable_state: 'clean'
          },
          {
            number: 3,
            title: 'Bump morgan from 1.10.0 to 1.10.1',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'ghi789' },
            mergeable: true,
            mergeable_state: 'clean'
          }
        ]
      });

      // The second PR fails, but processing continues to merge the third PR.
      mockOctokit.rest.pulls.merge.mockImplementation(({ pull_number }) => {
        if (pull_number === 1 || pull_number === 3) {
          return Promise.resolve({ data: { merged: true } });
        } else if (pull_number === 2) {
          return Promise.reject(new Error('PR #2 merge conflict'));
        }
      });

      const result = await run();

      expect(result).toBe(2);
      expect(core.setOutput).toHaveBeenCalledWith('merged-pr-count', 2);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(3);
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Successfully merged PR #1'));
      expect(core.info).toHaveBeenCalledWith(expect.stringContaining('Successfully merged PR #3'));
      expect(core.setFailed).toHaveBeenCalledWith('Failed to merge PR #2: PR #2 merge conflict');
      expect(core.summary.addRaw).toHaveBeenCalledWith(expect.stringContaining('2 merged.'));
      expect(core.summary.addRaw).toHaveBeenCalledWith(expect.stringContaining('Merge failed: PR #2 merge conflict'));
      expect(core.summary.write).toHaveBeenCalled();
    });
  });

  test('should approve PR before merging when auto-approve is enabled', async () => {
      // Set auto-approve to true
      core.getInput.mockImplementation((name) => {
        if (name === 'auto-approve') return 'true';
        return defaultInputs[name] || '';
      });

      // Mock successful approval
      mockOctokit.rest.pulls.createReview.mockResolvedValue({});

      const result = await run();

      // Verify approval was called
      expect(mockOctokit.rest.pulls.createReview).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        pull_number: 1,
        event: 'APPROVE',
      });

      // Verify merge still happened
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(result).toBe(1);
    });

    test('should skip merge when approval fails', async () => {
      // Set auto-approve to true
      core.getInput.mockImplementation((name) => {
        if (name === 'auto-approve') return 'true';
        return defaultInputs[name] || '';
      });

      // Mock failed approval
      mockOctokit.rest.pulls.createReview.mockRejectedValue(
        new Error('Approval failed')
      );

      const result = await run();

      // Verify approval was attempted
      expect(mockOctokit.rest.pulls.createReview).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        pull_number: 1,
        event: 'APPROVE',
      });

      // Verify merge was NOT called
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();

      // Verify warning was logged
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining(
          'Skipping merge of PR #1 due to approval failure'
        )
      );

      expect(result).toBe(0);
    });

    test('should not attempt approval when auto-approve is disabled', async () => {
      // Auto-approve is false by default
      const result = await run();

      // Verify approval was NOT called
      expect(mockOctokit.rest.pulls.createReview).not.toHaveBeenCalled();

      // Verify merge still happened
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(result).toBe(1);
    });

    test('should handle mixed approval success/failure with multiple PRs', async () => {
      // Set up multiple PRs
      mockOctokit.rest.pulls.list.mockResolvedValue({
        data: [
          { 
            number: 1, 
            title: 'Bump lodash from 4.17.20 to 4.17.21',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean'
          },
          { 
            number: 2, 
            title: 'Bump axios from 0.21.1 to 0.21.4',
            user: { login: 'dependabot[bot]' },
            created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
            head: { sha: 'def456' },
            mergeable: true,
            mergeable_state: 'clean'
          }
        ]
      });

      // Set auto-approve to true
      core.getInput.mockImplementation(name => {
        if (name === 'auto-approve') return 'true';
        return defaultInputs[name] || '';
      });

      // Mock approval: succeed for PR 1, fail for PR 2
      mockOctokit.rest.pulls.createReview
        .mockResolvedValueOnce({}) // PR 1 approval succeeds
        .mockRejectedValueOnce(new Error('Approval failed')); // PR 2 approval fails

      const result = await run();

      // Verify both approvals were attempted
      expect(mockOctokit.rest.pulls.createReview).toHaveBeenCalledTimes(2);
      
      // Verify only PR 1 was merged (PR 2 was skipped due to approval failure)
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith({
        owner: 'owner',
        repo: 'repo',
        pull_number: 1,
        merge_method: 'merge'
      });

      // Verify warning for skipped PR
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('Skipping merge of PR #2 due to approval failure')
      );

      expect(result).toBe(1);
    });

    test('should handle approval with retry logic when base branch changes', async () => {
      // Set auto-approve to true
      core.getInput.mockImplementation(name => {
        if (name === 'auto-approve') return 'true';
        return defaultInputs[name] || '';
      });

      // Mock successful approval
      mockOctokit.rest.pulls.createReview.mockResolvedValue({});

      // Mock merge to fail first time (base branch modified), then succeed
      mockOctokit.rest.pulls.merge
        .mockRejectedValueOnce(new Error('Base branch was modified. Review and try the merge again.'))
        .mockResolvedValueOnce({ data: { merged: true } });

      const result = await run();

      // Verify approval was called once
      expect(mockOctokit.rest.pulls.createReview).toHaveBeenCalledTimes(1);
      
      // Verify merge was attempted twice (original + retry)
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(2);
      
      expect(result).toBe(1);
    });

    test('should not duplicate approvals when retrying merge', async () => {
      // Set auto-approve to true
      core.getInput.mockImplementation(name => {
        if (name === 'auto-approve') return 'true';
        return defaultInputs[name] || '';
      });

      // Mock successful approval
      mockOctokit.rest.pulls.createReview.mockResolvedValue({});

      // Mock merge to fail first time, then succeed
      mockOctokit.rest.pulls.merge
        .mockRejectedValueOnce(new Error('Base branch was modified'))
        .mockResolvedValueOnce({ data: { merged: true } });

      const result = await run();

      // Critical: approval should only happen ONCE, not on retry
      expect(mockOctokit.rest.pulls.createReview).toHaveBeenCalledTimes(1);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(2);
      
      expect(result).toBe(1);
    });

  describe('update-branch-before-merge integration', () => {
    const behindPR = {
      number: 1,
      title: 'Bump lodash from 4.17.20 to 4.17.21',
      user: { login: 'dependabot[bot]' },
      created_at: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString(),
      head: { sha: 'abc123' }
    };

    beforeEach(() => {
      core.getInput.mockImplementation(name => {
        if (name === 'update-branch-before-merge') return 'true';
        if (name === 'max-update-wait-seconds') return '60';
        return defaultInputs[name] || '';
      });

      mockOctokit.rest.pulls.list.mockResolvedValue({ data: [behindPR] });
    });

    test.each(['missing CI', 'successful manual CI', 'required approval'])('waits for eligible required CI before merging the rebased head: %s', async scenario => {
      jest.useFakeTimers();
      try {
        const behindDetails = {
          node_id: 'PR_1',
          mergeable: true,
          mergeable_state: 'behind',
          base: { ref: 'main', sha: 'base123' },
          head: { sha: 'abc123' }
        };
        let checksReady = false;
        let checkPolls = 0;
        let approved = false;
        if (scenario === 'required approval') {
          core.getInput.mockImplementation(name => {
            if (name === 'update-branch-before-merge' || name === 'auto-approve') return 'true';
            return defaultInputs[name] || '';
          });
          mockOctokit.rest.pulls.createReview.mockImplementationOnce(async () => {
            approved = true;
            return {};
          });
        }
        mockOctokit.rest.pulls.get
          .mockResolvedValueOnce({ data: behindDetails })
          .mockResolvedValueOnce({ data: behindDetails })
          .mockImplementation(async () => ({
            data: {
              ...behindDetails,
              head: { sha: 'rebased123' },
              mergeable_state: checksReady && (scenario !== 'required approval' || approved) ? 'clean' : 'blocked'
            }
          }));
        mockOctokit.rest.repos.getBranchRules.mockResolvedValue({
          data: [{
            type: 'required_status_checks',
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: 'Lint and build', integration_id: 15368 }]
            }
          }]
        });
        mockOctokit.rest.repos.getCombinedStatusForRef.mockResolvedValue({
          data: { state: 'pending', total_count: 0, statuses: [] }
        });
        mockOctokit.rest.checks.listForRef.mockImplementation(async ({ ref }) => {
          if (ref === 'abc123') {
            return { data: { check_runs: [{ name: 'Lint and build', app: { id: 15368 }, status: 'completed', conclusion: 'success' }] } };
          }
          checkPolls++;
          if (checkPolls === 1) {
            return {
              data: {
                check_runs: scenario === 'missing CI' ? [] : [{
                  name: 'Lint and build',
                  app: { id: 15368, slug: 'github-actions' },
                  check_suite: { id: 300 },
                  status: 'completed',
                  conclusion: 'success'
                }]
              }
            };
          }
          checksReady = checkPolls >= 3;
          return {
            data: {
              check_runs: [{
                name: 'Lint and build',
                app: { id: 15368, slug: 'github-actions' },
                check_suite: { id: 400 },
                status: checksReady ? 'completed' : 'queued',
                conclusion: checksReady ? 'success' : null
              }]
            }
          };
        });
        mockOctokit.rest.actions.listWorkflowRunsForRepo.mockImplementation(async ({ check_suite_id }) => ({
          data: { workflow_runs: [{ check_suite_id, event: check_suite_id === 300 ? 'workflow_dispatch' : 'pull_request' }] }
        }));
        mockOctokit.rest.pulls.merge.mockImplementation(async () => {
          if (!checksReady) {
            throw new Error('Repository rule violations found: Required status check "Lint and build" is queued');
          }
          if (scenario === 'required approval' && !approved) {
            throw new Error('Pull request review is required');
          }
          return { data: { merged: true } };
        });

        const result = run();
        await jest.runAllTimersAsync();

        expect(await result).toBe(1);
        expect(core.setFailed).not.toHaveBeenCalled();
        expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith({
          owner: 'owner', repo: 'repo', pull_number: 1, merge_method: 'merge', sha: 'rebased123'
        });
      } finally {
        jest.useRealTimers();
      }
    });

    test('uses native API rebase and merges only the validated updated head', async () => {
      const behindDetails = {
        node_id: 'PR_1',
        mergeable: true,
        mergeable_state: 'behind',
        base: { ref: 'main', sha: 'base123' },
        head: { sha: 'abc123' }
      };
      mockOctokit.rest.pulls.get
        .mockResolvedValueOnce({ data: behindDetails })
        .mockResolvedValueOnce({ data: behindDetails })
        .mockResolvedValue({
          data: { ...behindDetails, mergeable_state: 'clean', head: { sha: 'rebased123' } }
        });

      expect(await run()).toBe(1);

      expect(mockOctokit.graphql).toHaveBeenCalledWith(
        expect.stringContaining('updatePullRequestBranch'),
        { pullRequestId: 'PR_1', expectedHeadOid: 'abc123' }
      );
      expect(mockOctokit.graphql.mock.calls[0][0]).toContain('updateMethod: REBASE');
      expect(mockOctokit.rest.pulls.updateBranch).not.toHaveBeenCalled();
      expect(mockOctokit.rest.repos.getCombinedStatusForRef).toHaveBeenLastCalledWith({
        owner: 'owner', repo: 'repo', ref: 'rebased123', per_page: 100, page: 1
      });
      expect(mockOctokit.rest.pulls.listCommits).toHaveBeenCalledTimes(2);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledWith({
        owner: 'owner', repo: 'repo', pull_number: 1, merge_method: 'merge', sha: 'rebased123'
      });
    });

    test('does not merge while the old head still has successful checks', async () => {
      jest.useFakeTimers();
      try {
        core.getInput.mockImplementation(name => {
          if (name === 'update-branch-before-merge') return 'true';
          if (name === 'max-update-wait-seconds') return '1';
          return defaultInputs[name] || '';
        });
        mockOctokit.rest.pulls.get.mockResolvedValue({
          data: {
            node_id: 'PR_1',
            mergeable: true,
            mergeable_state: 'behind',
            head: { sha: 'abc123' }
          }
        });

        const result = run();
        await jest.advanceTimersByTimeAsync(1100);

        expect(await result).toBe(0);
        expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
        expect(core.warning).toHaveBeenCalledWith(expect.stringContaining('Timeout waiting for checks'));
      } finally {
        jest.useRealTimers();
      }
    });

    test('does not merge when the updated head contains non-Dependabot commits', async () => {
      const behindDetails = {
        node_id: 'PR_1',
        mergeable: true,
        mergeable_state: 'behind',
        base: { ref: 'main', sha: 'base123' },
        head: { sha: 'abc123' }
      };
      mockOctokit.rest.pulls.get
        .mockResolvedValueOnce({ data: behindDetails })
        .mockResolvedValueOnce({ data: behindDetails })
        .mockResolvedValue({
          data: { ...behindDetails, mergeable_state: 'clean', head: { sha: 'rebased123' } }
        });
      mockOctokit.rest.pulls.listCommits
        .mockResolvedValueOnce({
          data: [{ sha: 'abc123', author: { login: 'dependabot[bot]' } }]
        })
        .mockResolvedValue({
          data: [{ sha: 'rebased123', author: { login: 'custom-app[bot]' }, committer: { login: 'custom-app[bot]' } }]
        });

      expect(await run()).toBe(0);
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('contains commits from authors other than Dependabot')
      );
    });

    test('keeps the validated head pinned when retrying after a base branch change', async () => {
      mockOctokit.rest.pulls.get
        .mockResolvedValueOnce({ data: { node_id: 'PR_1', mergeable: true, mergeable_state: 'behind', base: { ref: 'main', sha: 'base123' }, head: { sha: 'abc123' } } })
        .mockResolvedValueOnce({ data: { node_id: 'PR_1', mergeable: true, mergeable_state: 'behind', base: { ref: 'main', sha: 'base123' }, head: { sha: 'abc123' } } })
        .mockResolvedValue({ data: { mergeable: true, mergeable_state: 'clean', base: { ref: 'main', sha: 'base123' }, head: { sha: 'rebased123' } } });
      mockOctokit.rest.pulls.merge
        .mockRejectedValueOnce(new Error('Base branch was modified'))
        .mockResolvedValue({ data: { merged: true } });

      const result = await run();

      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(2);
      for (const [request] of mockOctokit.rest.pulls.merge.mock.calls) {
        expect(request).toMatchObject({ sha: 'rebased123', merge_method: 'merge' });
      }
      expect(result).toBe(1);
    });

    test.each(['head', 'base', 'test merge'])('does not retry a merge after the validated %s changes', async change => {
      const behindDetails = {
        node_id: 'PR_1',
        mergeable: true,
        mergeable_state: 'behind',
        base: { ref: 'main', sha: 'base123' },
        head: { sha: 'abc123' }
      };
      const updatedDetails = {
        ...behindDetails, mergeable_state: 'clean', head: { sha: 'rebased123' }
      };
      mockOctokit.rest.pulls.get
        .mockResolvedValueOnce({ data: behindDetails })
        .mockResolvedValueOnce({ data: behindDetails })
        .mockResolvedValueOnce({ data: updatedDetails })
        .mockResolvedValueOnce({ data: updatedDetails })
        .mockResolvedValue({
          data: {
            ...updatedDetails,
            ...(change === 'head' ? { head: { sha: 'changed123' } } : {}),
            ...(change === 'base' ? { base: { ref: 'main', sha: 'changed-base' } } : {}),
            ...(change === 'test merge' ? { merge_commit_sha: 'changed-merge' } : {})
          }
        });
      mockOctokit.rest.pulls.merge.mockRejectedValueOnce(new Error('Base branch was modified'));

      expect(await run()).toBe(0);
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('branch changed after rebase validation')
      );
    });

    test('skips merge when branch update fails', async () => {
      mockOctokit.rest.pulls.get.mockResolvedValue({
        data: { node_id: 'PR_1', mergeable: true, mergeable_state: 'behind', head: { sha: 'abc123' } }
      });
      mockOctokit.graphql.mockRejectedValue(new Error('Merge conflict'));

      const result = await run();

      expect(mockOctokit.graphql).toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.updateBranch).not.toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('Skipping merge of PR #1 due to branch update failure')
      );
      expect(result).toBe(0);
    });

    test('skips merge when checks fail after branch update', async () => {
      // First pulls.get (findMergeablePRs): behind
      // Second pulls.get (pre-merge re-check): still behind → triggers update flow
      // Subsequent (waitForChecksAfterUpdate): clean
      mockOctokit.rest.pulls.get
        .mockResolvedValueOnce({ data: { node_id: 'PR_1', mergeable: true, mergeable_state: 'behind', head: { sha: 'abc123' } } })
        .mockResolvedValueOnce({ data: { node_id: 'PR_1', mergeable: true, mergeable_state: 'behind', head: { sha: 'abc123' } } })
        .mockResolvedValue({ data: { mergeable: true, mergeable_state: 'clean', base: { ref: 'main', sha: 'base123' }, head: { sha: 'rebased123' } } });
      // First call (findMergeablePRs): status success so PR is eligible; subsequent calls
      // (waitForChecksAfterUpdate): failure so checks are considered failed after branch update.
      mockOctokit.rest.repos.getCombinedStatusForRef
        .mockResolvedValueOnce({ data: { state: 'success' } })
        .mockResolvedValue({ data: { state: 'failure' } });

      const result = await run();

      expect(mockOctokit.graphql).toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).not.toHaveBeenCalled();
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('Skipping merge of PR #1 because checks did not pass after branch update')
      );
      expect(result).toBe(0);
    });

    test('does not update branch when mergeable_state is not behind', async () => {
      // PR is mergeable but not behind – updateBranch should be skipped entirely
      mockOctokit.rest.pulls.get.mockResolvedValue({
        data: { mergeable: true, mergeable_state: 'clean', head: { sha: 'abc123' } }
      });

      const result = await run();

      expect(mockOctokit.rest.pulls.updateBranch).not.toHaveBeenCalled();
      expect(mockOctokit.graphql).not.toHaveBeenCalled();
      expect(mockOctokit.rest.pulls.merge).toHaveBeenCalledTimes(1);
      expect(result).toBe(1);
    });
  });
});
