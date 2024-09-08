# Obsidian-BookStack Sync

## Description

Allows for notes to be synced between BookStack and Obsidian. Works as an Obsidian plugin.

## Specificities

The BookStack hierarchy has to be maintained in Obsidian for sync to be able to pull new entries to BookStack.

## Setup

Install the plugin by copying the full folder (included) in '<vault path>/.obsidian/plugins/.

At first laucnh, the direction of the sync is asked.

Go to the settings, to enter the URL of the BookStack remote installation.
You must have a key and secret for the API (with ability to see settings and all books).
The direction of the sync can be changed in this panel.
Syncing can be manually launched only or automatically initiated after a modification (LiveSync).
Finally, in targets, selected the shelves/folders to be synced. If none, the sync will not be active. Multiple can be selected.

## Dev Kit

Requires nodejs to compile.
For Windows:
- winget install Schniz.fnm
- fnm env --use-on-cd | Out-String | Invoke-Expression
- fnm use --install-if-missing 20
- npm install form-data --save
- npm install typescript --save
- npm install tslib --save
- npm install obsidian --save
- npm install builtin-modules --save
- npm install
- cls; npm run build; cp "main.js" "..\obsidian_vault\bookstack\.obsidian\plugins\bookstack-sync"

And don't forget to reload BookStack for changes to be effective.

## Useful docs

- https://demo.bookstackapp.com/api/docs
- https://docs.obsidian.md/Reference/TypeScript+API/Vault
