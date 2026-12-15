```
██╗███╗   ██╗████████╗ █████╗  █████╗ ███╗   ██╗███████╗████████╗████████╗ ██████╗
██║████╗  ██║╚══██╔══╝██╔══██╗██╔══██╗████╗  ██║██╔════╝╚══██╔══╝╚══██╔══╝██╔═══██╗
██║██╔██╗ ██║   ██║   ███████║███████║██╔██╗ ██║█████╗     ██║      ██║   ██║   ██║
██║██║╚██╗██║   ██║   ██╔══██║██╔══██║██║╚██╗██║██╔══╝     ██║      ██║   ██║   ██║
██║██║ ╚████║   ██║   ██║  ██║██║  ██║██║ ╚████║███████╗   ██║      ██║   ╚██████╔╝
╚═╝╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝╚══════╝   ╚═╝      ╚═╝    ╚═════╝
```

**Intaanetto** (インターネット) is a web browser that runs in your terminal. It is one Node.js file with no `node_modules`.

## Screenshot

![App screenshot](image/wikipadia_page)

## Features

- Text view that follows the real page layout, with images drawn inline
- JavaScript and CSS through your installed Chromium
- Tabs, URL bar, mouse support, menu, bookmarks and history
- Video and audio playback
- Search with [search.tiago.zip](https://search.tiago.zip), plus your own local search index
- Monochrome theme

## Requirements

- Linux
- Node.js 18 or newer
- Chromium or Chrome (optional, but needed for JavaScript, CSS, images and video)

## Installation

### Quick install

```bash
curl -fsSL https://raw.githubusercontent.com/Vinzcoder/Intanneto/refs/heads/main/install.sh | bash
```

### From a clone

```bash
git clone https://github.com/vinz-org/intaanetto.git
cd intaanetto
bash install.sh
```

The installer checks for Node.js and asks before installing anything. It puts the app in `~/.local/share/intaanetto` and the `intaanetto` command in `~/.local/bin`.

If your shell can’t find the command, add `~/.local/bin` to your `PATH` (in fish: `fish_add_path ~/.local/bin`).

**Ubuntu note:** the Snap version of Chromium may fail to start from Intaanetto. Google Chrome works as an alternative.

## Usage

```bash
intaanetto
intaanetto example.com
```

| Key | Action |
|---|---|
| `g` | URL bar or web search |
| `s` | Search box on the home page |
| number, `Enter` | Open a link, play a video or fill in a field |
| `n`, number, `Enter` | Open a link in a new tab |
| `t` / `x` / `Tab` | New, close and switch tabs |
| `b` / `]` | Back / forward |
| `r` | Reload |
| `j` / `k` / `Space` | Scroll |
| `m` | Play or pause sound |
| `d` / `B` / `Y` | Bookmark, bookmarks, history |
| `v` | Picture view (Konsole, Kitty, WezTerm, Ghostty) |
| `c` | Color / monochrome in picture view |
| `?` | Menu |
| `q` | Quit |

In the URL bar, `:crawl <site>` adds a site to your local index, `:local <words>` searches it and `:forget` erases it.

## Data and privacy

Intaanetto stores its index, history, bookmarks and browser cookies in `~/.intaanetto`. The index includes text from pages you visit.

## Uninstall

```bash
rm -rf ~/.local/share/intaanetto ~/.local/bin/intaanetto
rm -rf ~/.intaanetto   # also removes your data
```

## Limitations

A terminal has one font size, so pages won’t look exactly like they do in a graphical browser. Very busy sites may look crowded.
