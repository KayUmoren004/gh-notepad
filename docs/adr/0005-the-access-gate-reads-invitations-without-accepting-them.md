# The access gate reads invitations without accepting them, and runs again after sign-in

Someone off the allow list may sign in with a pending invitation to one of the owner's notebooks, or with one they accepted (ADR 0004). Nothing is accepted for them: they accept in the app. GitHub shows an invitee a repository's owner and description, but not its topics, until they accept. So a pending invitation counts as being to a notebook when its repository carries the description the app gives every shared notebook it creates ("A shared notebook, kept by gh-notepad"). An accepted invitation counts when the member can open a notebook the owner owns (one tagged with the notebook topic). The app offers to accept only invitations it can tell are to notebooks, and refuses any other. The gate also runs after sign-in, so removing someone ends their access without waiting for their 180-day session cookie to expire. The allow list is checked on every request, which costs nothing. Invitations are asked of GitHub again at most once an hour per member. A member who no longer passes has their session ended, and their notes stay on the device.

This deviates from spec #1 and ticket #22, which said "a pending owner invitation is accepted on sign-in". Accepting on sign-in could accept an invitation to an unrelated repository on the person's GitHub account just because they tried to sign in. The topic can't decide while an invitation is pending, so the description is the tightest check GitHub allows.

## Considered options

- **Accept every pending invitation from the owner on sign-in, then check the topic** (what #22 built): rejected. It accepts invitations to unrelated repositories without the member asking.
- **Let in anyone with any pending invitation from the owner**: rejected. An invitation to the owner's code repository would let its invitee in.
- **Check the repository's topics or files from the invitee's side**: impossible. GitHub answers 404 for a private repository until its invitation is accepted, and the invitation's `minimal-repository` carries no topics.
- **Re-check the gate on every request**: rejected. It would cost GitHub requests on every sync for members admitted by invitation.

## Consequences

- The owner's app repairs descriptions: whenever a member's app lists their notebooks (at every sync's notebook listing, about every five minutes while it is open), every repository they own and administer that carries the notebook topic but not the shared-notebook description gets that description. Their personal notebook and notebooks owned by anyone else are never changed. A description the owner sets by hand on a notebook is therefore replaced. A repair GitHub refuses or can't make is skipped and tried at the next listing, and nothing is sent when every description is already right.
- The remaining case: an invitation to a notebook tagged by hand, or whose description was changed, sent before the owner next opens the app, neither lets its pending invitee in nor appears in the app's invitations until then. The invitee can still accept it on github.com, after which the topic decides as for any accepted invitation.
- Taking someone off `ALLOWED_GITHUB_USERS` ends their session at their next request after the redeploy. Cancelling the invitation that let someone in, or removing them from the notebook they joined, ends theirs within an hour.
- When GitHub can't answer the hourly check, the member is not signed out (the gate fails open); it is asked again five minutes later, not at every request, so a GitHub that is rate limiting or struggling isn't asked more often.
