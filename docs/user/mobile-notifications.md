# Mobile notifications

Get push alerts, Live Activities, and home-screen widgets on iOS and Android when agents finish, fail, or need your approval or input.

## Prerequisites

- Sign in to **T3 Connect** on both your phone and host machine. On Android you can instead [send alerts from your own server](#android-alerts-without-t3-connect).
- With T3 Connect, enable **Publish agent activity** in **Settings → Sharing & access** on the host.
- Enable **Device Notifications** in **Settings → Notifications** on mobile (Android requires Android 7.0+ and Google Play services).

## Live updates and widgets

- **Live progress**: Enable **Live Activity Updates** (iOS), **Agent Live Updates** (Android 16+, check **Live Update Settings** if missing), or **Ongoing Agent Activity** (older Android). Finished results stay visible for up to 15 minutes.
- **Silent live updates (Android 8+)**: Keep **Ongoing agent activity** on and disable **Agent alerts** in Android system notification settings.
- **iOS widget**: Add the **Agent Activity** widget to your Home Screen or Lock Screen (refreshes when you open T3; marks unfinished work stale after 10 minutes).

## Android alerts without T3 Connect

Your server can send alerts straight to your phone through Google, without a T3 account. You get the same alerts when a thread needs you, finishes, or fails, but no ongoing activity notification. This works over any connection, including direct and Tailscale.

You need a T3 Code Android app that you built with your own Firebase project. The app from Google Play only accepts alerts from T3 Connect.

1. In the Firebase console, create a service account key for the project your app was built with.
2. On each server, run `t3 push < service-account.json`, then delete the file. All servers must use the same Firebase project.
3. On the phone, stay signed out of T3 Connect, connect to the server, and turn on **Device Notifications** in **Settings → Notifications**. Reopen the app if you add a key later.

To keep using T3 Connect for your connections in such a build, build it with `T3CODE_ANDROID_OWN_FIREBASE=1`. Your servers then alert the phone whether or not you are signed in, and T3 Connect sends it no alerts or live updates.

`t3 push --status` shows the Firebase project and how many phones are registered. `t3 push --clear` removes the key and stops the alerts.

Google receives the thread title, the project title, and the status (such as "Done" or "Approval") of each alert, along with the ids that open the right thread.

If you remove an environment while your phone cannot reach it, revoke the phone's access on that server to stop its alerts.

## Notes

- Ordinary alerts are muted while the mobile app is in the foreground, though viewing a thread on another device does not silence your phone.
- Force-stopping T3 Code in Android system Settings pauses push delivery until you reopen the app.
