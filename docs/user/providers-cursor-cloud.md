# Cursor Cloud

Run Cursor's cloud agents from T3 Code. The agent works on Cursor's machines, on its own copy of your repository, and keeps going when your computer is off.

To run Cursor on your own machine instead, use [Grok Build](./providers-grok.md).

## Prerequisites and sign-in

- A **paid Cursor plan**. Runs count toward it.
- The project's Git remote is on a host Cursor supports, such as GitHub, GitLab, Bitbucket Cloud or Azure DevOps, and that repository is **connected to Cursor** in your [Cursor dashboard](https://cursor.com/dashboard).

1. Sign in to **Grok Build** in **Settings → Providers**. Cursor Cloud uses the same sign-in.
2. Choose **Add provider → Cursor Cloud** and turn it on.

To use an API key instead, set `CURSOR_API_KEY` on Cursor Cloud.

## Start a thread

Pick a **Cursor Cloud** model in the composer, then choose the branch to start from. The agent only sees **pushed** commits:

- If the branch has commits you have not pushed, the message is not sent and T3 Code tells you what to push.
- Changes you have not committed are never included. The first line of the thread says so if there are any.

If the project has several remotes, T3 Code uses the one the branch is set to push to, then `origin`.

A scheduled task that runs in a **New worktree** starts the cloud agent from its base branch. It makes no worktree on your machine.

## While it works

- Text, thinking and tool calls appear live. You can queue messages, steer, and stop the run.
- If you lose the connection or restart T3 Code, the cloud agent keeps working and the thread catches up. After a restart, this needs [Continue threads after restarts](./updating.md#continue-threads-after-restarts), which is on by default.
- When the agent pushes a branch, T3 Code links it to the thread, so its pull request shows up once there is one. T3 Code does not open a pull request on its own. Ask the agent for one, or open it yourself.
- The first line of the thread has the agent's address on cursor.com. Open the line to copy it. A message you send there is not shown in T3 Code.

## Limits

- Cloud threads always run with **Full access**. The agent cannot stop to ask for approval.
- The terminal, files, diffs and checkpoints belong to your machine, so they are not available, and neither is **Edit from here**.
- You can attach images, and files with text in them up to 256 KB of text per message. Push anything else to the repository.
- Your local MCP servers, skills and environment variables are not sent to Cursor. Set those up in Cursor.
- Deleting or archiving a thread does not stop its cloud run. Press **Stop** first.
- **Stop** ends the run T3 Code started. Cursor does not always say which run that was, so avoid messaging the same agent on cursor.com while a thread is working: **Stop** may end that run instead.
- If T3 Code cannot reach Cursor while it sends or stops, the agent may keep working. Check it on cursor.com.
- A thread that has a cloud agent cannot move to another project. Start a new thread there instead.
- If you switch a thread from Cursor Cloud to a local provider, it continues in your project folder. Check out the agent's branch there first if you need its changes. The first local run shows no diff.
- If you switch a thread that has a worktree to Cursor Cloud, the agent starts from the worktree's branch. The thread names the branches it pushes but does not link them.
