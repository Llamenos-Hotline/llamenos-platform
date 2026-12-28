fastlane documentation
----

# Installation

Make sure you have the latest version of the Xcode command line tools installed:

```sh
xcode-select --install
```

For _fastlane_ installation instructions, see [Installing _fastlane_](https://docs.fastlane.tools/#installing-fastlane)

# Available Actions

## Android

### android dry_run

```sh
[bundle exec] fastlane android dry_run
```

Check publishing access: open an edit, have Play validate it, delete it

### android metadata

```sh
[bundle exec] fastlane android metadata
```

Upload metadata and screenshots (no binary); needs SUPPLY_VERSION_CODE for the changelog

### android internal

```sh
[bundle exec] fastlane android internal
```

Upload AAB to internal test track

### android promote_to_production

```sh
[bundle exec] fastlane android promote_to_production
```

Promote internal build to production

----

This README.md is auto-generated and will be re-generated every time [_fastlane_](https://fastlane.tools) is run.

More information about _fastlane_ can be found on [fastlane.tools](https://fastlane.tools).

The documentation of _fastlane_ can be found on [docs.fastlane.tools](https://docs.fastlane.tools).
