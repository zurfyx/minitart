# Upload to TestFlight

A job in a minitart VM can build your iPhone app, have Apple sign it and send it to TestFlight. It
needs one App Store Connect key. You don't export or store a distribution certificate: Apple holds
the one that signs.

The steps below come from workflows that send apps to TestFlight from minitart VMs. The file itself,
with its made-up names, has not been run.

## 1. Prepare the app, once

- In App Store Connect, create the app's record.
- In Xcode, turn on "Automatically manage signing", then archive and upload one build yourself. Xcode
  registers the app's ID and its capabilities, which the job does not do.

## 2. Create the key

In App Store Connect, under **Users and Access**, **Integrations**, generate a **team** key with the
**Admin** role. An individual key cannot make the profile that signing needs. The workflows this page
comes from use Admin; a lesser role was not tried. Download the `.p8` file, which Apple offers once,
and note the key's ID and the issuer ID.

This key can act on every app in your account. Keep it out of every other job.

## 3. Keep it in an environment on GitHub

In the repo's **Settings**, **Environments**, create `testflight`:

1. Under **Deployment branches and tags**, allow only the tags you release from, such as `v*`.
   A job on any other branch or tag, a pull request's included, is then refused the key.
2. Add three secrets: `ASC_KEY` (the contents of the `.p8` file), `ASC_KEY_ID` and
   `ASC_ISSUER_ID`.

**Whoever can push such a tag can use the key**, with whatever workflow the tagged commit holds. Under
**Settings**, **Rules**, add a tag ruleset for `v*` that restricts who may create or update one. A
coding agent that pushes with your login counts as you, so give it an account or a GitHub App of its
own.

On a private repo this needs GitHub Pro or Team. The Free plan has only repository secrets there,
which a workflow on any branch can read.

## 4. Say how to export

Commit `ExportOptions.plist`, with your own team's ID:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>upload</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>ABCDE12345</string>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
</dict>
</plist>
```

## 5. Add the workflow

`.github/workflows/testflight.yml`, for a project `App.xcodeproj` with a scheme `App`:

```yaml
name: TestFlight

on:
  push:
    tags: ['v*']

permissions:
  contents: read

concurrency:
  group: testflight
  cancel-in-progress: false

jobs:
  testflight:
    runs-on: minitart-macos
    timeout-minutes: 45
    environment: testflight
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - name: Archive, not signed yet
        env:
          BUILD: ${{ github.run_number }}.${{ github.run_attempt }}
        run: |
          xcodebuild archive \
            -project App.xcodeproj -scheme App -configuration Release \
            -destination 'generic/platform=iOS' \
            -archivePath "$RUNNER_TEMP/App.xcarchive" \
            CURRENT_PROJECT_VERSION="$BUILD" CODE_SIGNING_ALLOWED=NO
          # Signed for nobody, to carry the app's entitlements to the next step.
          codesign --force --sign - --entitlements App.entitlements \
            "$RUNNER_TEMP/App.xcarchive/Products/Applications/App.app"
      - name: Sign and upload
        env:
          ASC_KEY: ${{ secrets.ASC_KEY }}
          ASC_KEY_ID: ${{ secrets.ASC_KEY_ID }}
          ASC_ISSUER_ID: ${{ secrets.ASC_ISSUER_ID }}
        run: |
          umask 077
          printf '%s\n' "$ASC_KEY" > "$RUNNER_TEMP/AuthKey.p8"
          xcodebuild -exportArchive \
            -archivePath "$RUNNER_TEMP/App.xcarchive" \
            -exportOptionsPlist ExportOptions.plist \
            -exportPath "$RUNNER_TEMP/export" \
            -allowProvisioningUpdates \
            -authenticationKeyPath "$RUNNER_TEMP/AuthKey.p8" \
            -authenticationKeyID "$ASC_KEY_ID" \
            -authenticationKeyIssuerID "$ASC_ISSUER_ID"
```

- **The archive is not signed on purpose.** Each VM is new, so signing there would make a new
  development certificate on every run.
- **An app with extensions** signs each one in `PlugIns/` the same way, with its own entitlements,
  before the app. An app with no entitlements leaves `--entitlements` out.
- **Write out every `$(…)` in the entitlements file**, such as `$(AppIdentifierPrefix)`. Xcode fills
  them in and `codesign` doesn't. Give the file's own path, often `App/App.entitlements`.
- **The build number** is the run's, and a second attempt counts up. App Store Connect refuses a
  number it has seen. It reaches the app when its `CFBundleVersion` is `$(CURRENT_PROJECT_VERSION)`,
  as in a new Xcode project.
- **The key is in the VM while the job runs**, as on any runner, and goes with the VM. Any action or
  package in this job could read it, so add as few as you can.

## 6. Release

Raise the app's version in Xcode and commit it first: the tag doesn't set it, and the App Store takes
no more builds of a version it has approved. An app that already has builds starts here with a new
version, as the run's numbers begin at 1.

```bash
git tag v1.0.1
git push origin v1.0.1
```

Check: the job passes, and **Sign and upload** ends with `** EXPORT SUCCEEDED **`. The build is in
App Store Connect once Apple has processed it. If it says "Missing Compliance" there, testers don't
get it until you answer. An app that uses only exempt encryption, such as HTTPS, can answer for every
build: set `ITSAppUsesNonExemptEncryption` to `NO` in its `Info.plist`.
