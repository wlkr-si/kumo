# Rooms

A scan that lands in your Downloads folder, by AirDrop for example, is a room. There is nothing to import. Ask for it by name.

```sh
./kumo rooms
./kumo rooms rename "Scan 2026-12-22 08.27" "My office"
./kumo size "my office" --a 11,35,42 --b 11,85,56 --a 4,22,59 --b 4,93,57 --along level
```

Every command that reads a scan takes a path, a name, part of a name or an ID. A path to a file that exists always wins, and anything written like a path (with a slash, a leading `.` or `~`, or an extension such as `.kumo`) is only ever treated as one.

## Names

- A file you named yourself keeps that name. The iPhone app's own file names become `Scan 2026-12-22 08.27`, in this Mac's time.
- A file name that would read as a path or an option is tidied: a leading `.`, `~` or `-` and extra extensions are dropped and it is cut at 80 characters. If nothing usable is left, the room gets the date instead.
- Capitals, extra spaces and accents do not matter, and part of a name is enough when only one room has it. When several do, Kumo lists them and you pick one by its whole name or ID.
- The ID comes from the recording, so it stays when you move or rename the file. Copies of one scan are one room.
- Renaming a room changes only Kumo's note of the name. The file is never renamed, moved, edited or uploaded.

## Where Kumo looks

It looks each time you ask, in `~/Downloads` and the folders one level inside it. Nothing runs in the background.
```sh
./kumo rooms folder add ~/Documents/Scans
./kumo rooms folder remove ~/Downloads
```

## Videos

An ordinary video (`.mp4`, `.mov` or `.m4v`) is listed, and offered to an AI app, only when you choose its folder for videos:

```sh
./kumo rooms folder add ~/Movies/Rooms --videos
```

- Only that folder counts, not the folders inside it. A link to a video kept somewhere else is left out.
- A folder you already added shows no videos until you run this. To stop, remove the folder and add it again without `--videos`.
- `~/Downloads` and everything inside it is refused, by any name or link.
- A video has `source: video` and no scale, so it has pictures but no plan, 3D view or sizes.
- When a video and a scan share a name, the scan keeps it and the video's name gets its ID, such as `office (b0c5455e)`. A whole name always wins over part of one, so with a video `hall` and a scan `hallway`, `hall` is the video. A command that needs a scan then refuses and names the scan.

## When something is off

| You see | What it means |
| --- | --- |
| `status: partial` | The recording ends early. It may still be copying. What arrived can be read. |
| An entry under `skipped` | A damaged, empty or unreadable file, or a continuous recording. The message says which. |
| A folder marked `unreadable` | macOS has not let your terminal into it. Allow it under System Settings, Privacy and Security, Files and Folders. |
| `room_file_missing` | You renamed this room and its file has since left the watched folders. The name stays with it, so a new file of that name is listed with its ID added. |
| `videos_not_allowed` | You chose Downloads, or a folder inside it, for videos. Move the ones you want into another folder. |
| `settings_busy` | Another Kumo command is still saving. Nothing changed. Try again. |
| `name_taken` | Another room has that name, perhaps one whose file is gone. Rename that one first. |
| `settings_invalid` | The settings file is damaged. Kumo leaves it alone. Paths still work. |

Names and folders are kept in `~/Library/Application Support/Kumo/settings.json`. Set `KUMO_HOME` to keep them elsewhere, or `KUMO_FOLDERS` (colon separated) to look in other folders for one run.
