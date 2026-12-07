"""Tiny GTK 4 target for the desktop CI run.

The window title mirrors what happened to it, so a test can prove input landed
by reading the caption through KWin: typing into the entry sets
``dsh-cu echo [<text>]`` and clicking the button sets ``dsh-cu echo [clicked]``.
"""

import gi

gi.require_version("Gtk", "4.0")
from gi.repository import GLib, Gtk  # noqa: E402

TITLE = "dsh-cu echo"


def activate(app: Gtk.Application) -> None:
    window = Gtk.ApplicationWindow(application=app, title=TITLE, default_width=480, default_height=240)
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=12, margin_top=24, margin_bottom=24,
                  margin_start=24, margin_end=24)
    entry = Gtk.Entry(placeholder_text="type here")
    entry.connect("changed", lambda e: window.set_title(f"{TITLE} [{e.get_text()}]"))
    button = Gtk.Button(label="Click me")
    button.connect("clicked", lambda _b: window.set_title(f"{TITLE} [clicked]"))
    box.append(entry)
    box.append(button)
    window.set_child(box)
    window.present()
    entry.grab_focus()


GLib.set_prgname("dsh-cu-echo")
application = Gtk.Application(application_id="dev.dshcu.Echo")
application.connect("activate", activate)
application.run(None)
