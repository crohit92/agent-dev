# Review criteria

What a reviewer checks on every pull request, for this project. agent-dev's
reviewer reads this file from the base branch, never from the PR under
review: a PR does not get to supply the standard it is judged by. Edit it to
match the project.

## Blocking

- The change does what its work item asks, and nothing it does not ask.
- New logic has tests, and the tests would fail without the change.
- The gates the PR body quotes pass.
- No secret, credential or personal data is committed.
- The PR body names its work item on a line of its own.

## Worth a comment, not blocking

- Names that say what a thing is for.
- A comment that explains why, where the code alone cannot.
- Dead code, or a copy of something that already exists.
