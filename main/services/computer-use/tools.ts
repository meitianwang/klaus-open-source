// Tool names, schemas and effect annotations retain the committed desktop contract.
// Auto-unlock availability is explicit until a native implementation is verified.
export const COMPUTER_USE_TOOLS = [
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "List the apps on this computer. Returns the set of apps that are currently running, as well as any that have been used in the last 14 days, including details on usage frequency",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {},
      "type": "object"
    },
    "name": "list_apps"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Launch or bring an application to the foreground directly by display name, localized name (e.g. WeChat / 微信), bundle identifier, or full app path. By default settles briefly, returns a compressed post-focus screen observation with the current cursor rendered, and synchronizes the active desktop snapshot so follow-up batch_actions can run immediately without a separate screenshot call. Set observe_after: false to skip the inline frame.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, localized name, full app path, or bundle identifier to open or focus",
          "type": "string"
        },
        "observe_after": {
          "default": true,
          "description": "Capture a settled compressed desktop observation and sync active desktop state after focusing (default true)",
          "type": "boolean"
        },
        "image_detail": {
          "description": "Optional resolution preset for the post-focus observation: fast (default 1024px), standard (1280px), or original (2560px)",
          "enum": [
            "standard",
            "fast",
            "original"
          ],
          "type": "string"
        },
        "include_cursor": {
          "default": true,
          "description": "Composite the live mouse cursor into the post-focus observation (default true)",
          "type": "boolean"
        }
      },
      "required": [
        "app"
      ],
      "type": "object"
    },
    "name": "open_app"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "Start an app use session if needed, then return its settled screenshot and accessibility tree. Call once per assistant turn before interacting. Input tools return updated state automatically; derive element indices from that latest state. Do not add manual delays before reading state. If accessibility omits content or remains unchanged, inspect the screenshot to judge the visible result. After an uncertain action or stale-state error, read fresh state before deciding whether to repeat input. If display-name resolution fails, use the exact application path or bundle ID from list_apps.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "disable_diff": {
          "description": "Return the full accessibility tree instead of the changes since the state you were last shown",
          "type": "boolean"
        },
        "force_screenshot": {
          "description": "Always include the screenshot image even if the visible frame matches the previous observation in this turn",
          "type": "boolean"
        },
        "image_detail": {
          "description": "Observation resolution preset: standard (default 1280px), fast (1024px), or original (up to 2560px for dense small text)",
          "enum": [
            "standard",
            "fast",
            "original"
          ],
          "type": "string"
        },
        "crop_region": {
          "additionalProperties": false,
          "description": "Optional zoomed crop rectangle in pixel coordinates of the previous observation screenshot for reading small text; coordinates returned in subsequent actions map cleanly to this crop",
          "properties": {
            "height": {
              "type": "number"
            },
            "width": {
              "type": "number"
            },
            "x": {
              "type": "number"
            },
            "y": {
              "type": "number"
            }
          },
          "required": [
            "x",
            "y",
            "width",
            "height"
          ],
          "type": "object"
        },
        "screen_targets": {
          "description": "Optional opt-in accessibility target screening via the configured fast model; automatically enabled only for text-only fallback models",
          "type": "boolean"
        }
      },
      "required": [
        "app"
      ],
      "type": "object"
    },
    "name": "get_app_state"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Click an element by index or pixel coordinates from the latest screenshot. Omit element_index when using x and y. Returns the updated screenshot and accessibility state.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "click_count": {
          "description": "Number of clicks. Defaults to 1",
          "type": "integer"
        },
        "key": {
          "description": "Optional key or '+'-separated chord held across the entire click sequence, then released. Use Shift for range selection or super for individual selection on macOS. Available on macOS.",
          "type": "string"
        },
        "duration": {
          "description": "Seconds to hold each mouse press before releasing it, from 0 to 30. Available on macOS and Windows.",
          "type": "number"
        },
        "element_index": {
          "description": "Element index to click",
          "type": "string"
        },
        "mouse_button": {
          "description": "Mouse button to click. Defaults to left.",
          "enum": [
            "left",
            "right",
            "middle",
            "l",
            "r",
            "m"
          ],
          "type": "string"
        },
        "confirm_reason": {
          "description": "Optional reason to show an in-place confirmation card near the target coordinates only for irreversible actions not explicitly authorized by the user in the current turn (such as actual financial payments, unspecified bulk permanent deletion, or out-of-scope submissions). Leave empty when the user explicitly instructed clicking, sending, closing, or deleting the specific target in this turn.",
          "type": "string"
        },
        "x": {
          "description": "X coordinate in screenshot pixel coordinates",
          "type": "number"
        },
        "y": {
          "description": "Y coordinate in screenshot pixel coordinates",
          "type": "number"
        }
      },
      "required": [
        "app"
      ],
      "type": "object"
    },
    "name": "click"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Invoke a secondary accessibility action exposed by an element",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "action": {
          "description": "Secondary accessibility action name",
          "type": "string"
        },
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "element_index": {
          "description": "Element identifier",
          "type": "string"
        }
      },
      "required": [
        "app",
        "element_index",
        "action"
      ],
      "type": "object"
    },
    "name": "perform_secondary_action"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Set the value of a settable accessibility element",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "element_index": {
          "description": "Element identifier",
          "type": "string"
        },
        "value": {
          "description": "Value to assign",
          "type": "string"
        }
      },
      "required": [
        "app",
        "element_index",
        "value"
      ],
      "type": "object"
    },
    "name": "set_value"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Select text inside a text element, or place the text cursor before or after it. Provide text exactly as it appears in the accessibility tree, including any Markdown formatting. If the text is not unique, provide surrounding prefix or suffix text to disambiguate it.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name or bundle identifier",
          "type": "string"
        },
        "element_index": {
          "description": "Text element identifier",
          "type": "string"
        },
        "prefix": {
          "description": "Optional text immediately before the target, used to disambiguate repeated matches",
          "type": "string"
        },
        "selection": {
          "description": "Whether to select the text or place the cursor before or after it. Defaults to text.",
          "enum": [
            "text",
            "cursor_before",
            "cursor_after"
          ],
          "type": "string"
        },
        "suffix": {
          "description": "Optional text immediately after the target, used to disambiguate repeated matches",
          "type": "string"
        },
        "text": {
          "description": "Target text as shown in the accessibility tree",
          "type": "string"
        }
      },
      "required": [
        "app",
        "element_index",
        "text"
      ],
      "type": "object"
    },
    "name": "select_text"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Scroll an element or a screenshot point in a direction by a number of pages",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "direction": {
          "description": "Scroll direction: up, down, left, or right",
          "type": "string"
        },
        "element_index": {
          "description": "Element identifier to scroll. Omit when scrolling at x and y.",
          "type": "string"
        },
        "pages": {
          "description": "Number of pages to scroll. Fractional values are supported. Defaults to 1",
          "type": "number"
        },
        "x": {
          "description": "X coordinate in screenshot pixel coordinates; used only without element_index",
          "type": "number"
        },
        "y": {
          "description": "Y coordinate in screenshot pixel coordinates; used only without element_index",
          "type": "number"
        }
      },
      "required": [
        "app",
        "direction"
      ],
      "type": "object"
    },
    "name": "scroll"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Drag from one point to another using pixel coordinates",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "from_x": {
          "description": "Start X coordinate",
          "type": "number"
        },
        "from_y": {
          "description": "Start Y coordinate",
          "type": "number"
        },
        "to_x": {
          "description": "End X coordinate",
          "type": "number"
        },
        "to_y": {
          "description": "End Y coordinate",
          "type": "number"
        }
      },
      "required": [
        "app",
        "from_x",
        "from_y",
        "to_x",
        "to_y"
      ],
      "type": "object"
    },
    "name": "drag"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Press and release a key or '+'-separated chord using X Window keysym-style names. Whitespace around '+' is ignored. Examples: a, Return, Tab, super+c, Control_L+a, Page_Down, Next, super+comma, KP_0. Standalone modifiers are released before this call ends; they do not stay held for a later click. Returns updated state after the UI settles.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "key": {
          "description": "Key or key combination to press",
          "type": "string"
        },
        "duration": {
          "description": "Seconds to hold the key before releasing it, from 0 to 30. The key is released even if the operation is cancelled.",
          "type": "number"
        },
        "confirm_reason": {
          "description": "Optional reason to show an in-place confirmation card only when pressing a key chord triggers an irreversible action not explicitly authorized by the user in the current turn (such as actual financial payments, unspecified bulk permanent deletion, or out-of-scope submissions). Leave empty when the user explicitly instructed clicking, sending, closing, or deleting the specific target in this turn.",
          "type": "string"
        }
      },
      "required": [
        "app",
        "key"
      ],
      "type": "object"
    },
    "name": "press_key"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Type literal text into the currently focused control in the specified app. Newlines simulate Return and may submit a message or form. Check the returned screenshot and accessibility state to confirm the result.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "text": {
          "description": "Literal text to type",
          "type": "string"
        }
      },
      "required": [
        "app",
        "text"
      ],
      "type": "object"
    },
    "name": "type_text"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Paste literal text into the currently focused control through the system pasteboard, then restore the user's clipboard. Newlines paste as-is and do not submit a message or form. format md or html additionally offers Markdown or HTML flavors to apps that accept them. Returns the updated screenshot and accessibility state.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "App name, full app path, or unambiguous bundle identifier",
          "type": "string"
        },
        "format": {
          "description": "Pasteboard flavor to offer: text, md, or html. Defaults to text.",
          "enum": [
            "text",
            "md",
            "html"
          ],
          "type": "string"
        },
        "text": {
          "description": "Literal text to paste",
          "type": "string"
        }
      },
      "required": [
        "app",
        "text"
      ],
      "type": "object"
    },
    "name": "paste"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "Capture the entire desktop across all visible displays as one screenshot. Available on macOS and Windows. Call once per assistant turn before sending desktop input; the desktop input tools use pixel coordinates from the latest desktop screenshot. Input goes to whichever application currently has focus, and no accessibility tree is provided.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "display_id": {
          "description": "Optional display identifier to focus high-resolution capture on one monitor in a multi-display setup",
          "type": "integer"
        },
        "view_mode": {
          "description": "Display framing mode: active_display anchors on the pointer/selected display at high resolution; all_displays stitches every monitor",
          "enum": [
            "active_display",
            "all_displays"
          ],
          "type": "string"
        },
        "screen_targets": {
          "description": "Optional opt-in visual target screening via the configured fast model when multimodal fast-track is available",
          "type": "boolean"
        },
        "force_screenshot": {
          "description": "Always include the screenshot image even if the visible frame matches the previous desktop capture in this turn",
          "type": "boolean"
        },
        "image_detail": {
          "description": "Observation resolution preset: standard (default 1280px), fast (1024px), or original (up to 2560px for dense small text)",
          "enum": [
            "standard",
            "fast",
            "original"
          ],
          "type": "string"
        },
        "crop_region": {
          "additionalProperties": false,
          "description": "Optional zoomed crop rectangle in pixel coordinates of the previous desktop screenshot for inspecting dense UI; subsequent desktop actions map cleanly to this crop",
          "properties": {
            "height": {
              "type": "number"
            },
            "width": {
              "type": "number"
            },
            "x": {
              "type": "number"
            },
            "y": {
              "type": "number"
            }
          },
          "required": [
            "x",
            "y",
            "width",
            "height"
          ],
          "type": "object"
        },
        "include_cursor": {
          "default": true,
          "description": "Composite the live system mouse cursor onto the screenshot so pointer-relative questions can identify what the cursor is over (default true)",
          "type": "boolean"
        },
        "include_ax_tree": {
          "default": false,
          "description": "Attach the compressed incremental accessibility tree summary for the foreground window alongside the desktop frame",
          "type": "boolean"
        }
      },
      "type": "object"
    },
    "name": "get_desktop_screenshot"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Click at a pixel coordinate from the latest desktop screenshot. The click reaches whatever is under that point in the current foreground application. Returns no screenshot; call get_desktop_screenshot to observe the result.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "click_count": {
          "description": "Number of clicks, from 1 to 3. Defaults to 1",
          "type": "integer"
        },
        "duration": {
          "description": "Seconds to hold each mouse press before releasing it, from 0 to 30. Available on macOS and Windows.",
          "type": "number"
        },
        "mouse_button": {
          "description": "Mouse button to click. Defaults to left.",
          "enum": [
            "left",
            "right",
            "middle",
            "l",
            "r",
            "m"
          ],
          "type": "string"
        },
        "confirm_reason": {
          "description": "Optional reason to show an in-place confirmation card near the target coordinates only for irreversible actions not explicitly authorized by the user in the current turn (such as actual financial payments, unspecified bulk permanent deletion, or out-of-scope submissions). Leave empty when the user explicitly instructed clicking, sending, closing, or deleting the specific target in this turn.",
          "type": "string"
        },
        "x": {
          "description": "X coordinate in desktop screenshot pixel coordinates",
          "type": "number"
        },
        "y": {
          "description": "Y coordinate in desktop screenshot pixel coordinates",
          "type": "number"
        }
      },
      "required": [
        "x",
        "y"
      ],
      "type": "object"
    },
    "name": "desktop_click"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Drag the left mouse button through an ordered path of two to sixteen desktop screenshot points. The button is pressed at the first point, moved smoothly through the rest and released at the last point in one operation.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "path": {
          "description": "Ordered points from press to release, from 2 to 16 entries",
          "items": {
            "properties": {
              "x": {
                "description": "X coordinate in desktop screenshot pixel coordinates",
                "type": "number"
              },
              "y": {
                "description": "Y coordinate in desktop screenshot pixel coordinates",
                "type": "number"
              }
            },
            "required": [
              "x",
              "y"
            ],
            "type": "object"
          },
          "type": "array"
        }
      },
      "required": [
        "path"
      ],
      "type": "object"
    },
    "name": "desktop_drag"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Hold the left mouse button across calls so the screen can be observed mid-drag. op start presses the button at x and y, move_to moves the held button to x and y, and end releases it at the last point. Take a desktop screenshot between steps to watch the drag effect; always end the drag when finished.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "op": {
          "description": "start presses the button, move_to moves the held button, end releases it",
          "enum": [
            "start",
            "move_to",
            "end"
          ],
          "type": "string"
        },
        "x": {
          "description": "X coordinate in desktop screenshot pixel coordinates; required for start and move_to",
          "type": "number"
        },
        "y": {
          "description": "Y coordinate in desktop screenshot pixel coordinates; required for start and move_to",
          "type": "number"
        }
      },
      "required": [
        "op"
      ],
      "type": "object"
    },
    "name": "desktop_drag_handle"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Move the mouse cursor to a desktop screenshot point and leave it there, for example to trigger a hover effect. The cursor stays where this call puts it.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "x": {
          "description": "X coordinate in desktop screenshot pixel coordinates",
          "type": "number"
        },
        "y": {
          "description": "Y coordinate in desktop screenshot pixel coordinates",
          "type": "number"
        }
      },
      "required": [
        "x",
        "y"
      ],
      "type": "object"
    },
    "name": "desktop_move"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Scroll the mouse wheel at a desktop screenshot point. delta_x and delta_y are wheel units where 120 is one notch; positive delta_y scrolls down and positive delta_x scrolls right. Provide at least one non-zero delta.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "delta_x": {
          "description": "Horizontal wheel units; 120 is one notch and positive scrolls right",
          "type": "integer"
        },
        "delta_y": {
          "description": "Vertical wheel units; 120 is one notch and positive scrolls down",
          "type": "integer"
        },
        "x": {
          "description": "X coordinate in desktop screenshot pixel coordinates",
          "type": "number"
        },
        "y": {
          "description": "Y coordinate in desktop screenshot pixel coordinates",
          "type": "number"
        }
      },
      "required": [
        "x",
        "y"
      ],
      "type": "object"
    },
    "name": "desktop_scroll"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Type literal text into the currently focused control on the desktop. Newlines simulate Return and may submit a message or form. Call get_desktop_screenshot afterwards to confirm the result.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "text": {
          "description": "Literal text to type",
          "type": "string"
        }
      },
      "required": [
        "text"
      ],
      "type": "object"
    },
    "name": "desktop_type_text"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Press a key or '+'-separated chord in the currently focused desktop control using X Window keysym-style names. Whitespace around '+' is ignored. Examples: a, Return, Tab, ctrl+c, alt+F4, Page_Down, Down.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "duration": {
          "description": "Seconds to hold the key before releasing it, from 0 to 30. The key is released even if the operation is cancelled.",
          "type": "number"
        },
        "key": {
          "description": "Key or key combination to press",
          "type": "string"
        },
        "confirm_reason": {
          "description": "Optional reason to show an in-place confirmation card only when pressing a key chord triggers an irreversible action not explicitly authorized by the user in the current turn (such as actual financial payments, unspecified bulk permanent deletion, or out-of-scope submissions). Leave empty when the user explicitly instructed clicking, sending, closing, or deleting the specific target in this turn.",
          "type": "string"
        }
      },
      "required": [
        "key"
      ],
      "type": "object"
    },
    "name": "desktop_press_key"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Paste literal text into the currently focused desktop control through the system clipboard, then restore the user's clipboard. Newlines paste as-is and do not submit a message or form. format md or html additionally offers Markdown or HTML flavors to apps that accept them.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "format": {
          "description": "Clipboard flavor to offer: text, md, or html. Defaults to text.",
          "enum": [
            "text",
            "md",
            "html"
          ],
          "type": "string"
        },
        "text": {
          "description": "Literal text to paste",
          "type": "string"
        }
      },
      "required": [
        "text"
      ],
      "type": "object"
    },
    "name": "desktop_paste"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Record the computer's audio output across apps, not the microphone or a single app. Only one recording can be active. Capture stops automatically at max_duration_ms; call stop_audio_recording to retrieve the result. Preserve the user's system volume and mute state; never change them to capture audio.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "max_duration_ms": {
          "description": "Capture limit in milliseconds, from 100 to 300000. Defaults to 60000.",
          "type": "integer"
        }
      },
      "type": "object"
    },
    "name": "start_audio_recording"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Stop the active system audio recording and return it as 24 kHz stereo WAV audio.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {},
      "type": "object"
    },
    "name": "stop_audio_recording"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "Read the user's standing Computer Use policy: blocked apps, saved always-allowed apps, and lock-screen auto-unlock. Other local apps can be used after approval. Read this before changing it, because the setter replaces whole lists.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {},
      "type": "object"
    },
    "name": "get_computer_use_policy"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Record blocked apps, always-allowed apps and lock-screen auto-unlock. Saved app approvals skip the app question; other local apps remain available after approval. Each list is replaced as given, so read the current policy first and send the full list; an omitted field is left alone. Takes effect on the next action, without restarting.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "auto_unlock": {
          "description": "Arm lock-screen auto-unlock attempts on macOS. Arming without a stored password opens a native secure password dialog and stores it in the keychain; never ask for the password in chat or pass it here. Disarming deletes the stored password. macOS may still require manual unlocking.",
          "type": "boolean"
        },
        "blocked_apps": {
          "description": "Apps that must never be operated, replacing the current list. An empty array blocks nothing. Matching is by substring, so \"terminal\" also covers \"iTerm2 Terminal\"",
          "items": {
            "type": "string"
          },
          "type": "array"
        },
        "always_allowed_apps": {
          "description": "Apps that may be used without asking again, replacing the saved app approvals. Other local apps remain available after approval. An empty array clears saved approvals.",
          "items": {
            "type": "string"
          },
          "type": "array"
        }
      },
      "type": "object"
    },
    "name": "set_computer_use_policy"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "Show click-through visual guide annotations (circles, boxes, arrows, lines, polylines, arcs, frosted platters, step badges, or short labels) on screen without moving the mouse, pressing keys, or taking focus. Supports temporary TTL or persistent per-display retention and manual per-group dismissal. Coordinates must come from the latest get_app_state (window mode) or get_desktop_screenshot (macOS and Windows full-desktop mode) in this assistant turn.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "annotations": {
          "description": "1 to 12 visual annotations to display in screenshot coordinates.",
          "items": {
            "additionalProperties": false,
            "properties": {
              "color": {
                "default": "accent",
                "description": "Semantic color (accent, warning, success, danger) or hex color (#RRGGBB / #RRGGBBAA)",
                "type": "string"
              },
              "end_angle": {
                "maximum": 720,
                "minimum": -360,
                "type": "number"
              },
              "group_id": {
                "maxLength": 64,
                "type": "string"
              },
              "height": {
                "maximum": 4096,
                "minimum": 1,
                "type": "number"
              },
              "id": {
                "maxLength": 64,
                "type": "string"
              },
              "label": {
                "maxLength": 80,
                "type": "string"
              },
              "points": {
                "description": "Ordered vertices for polyline annotations (2 to 64 points in screenshot coordinates)",
                "items": {
                  "additionalProperties": false,
                  "properties": {
                    "x": {
                      "maximum": 4096,
                      "minimum": 0,
                      "type": "number"
                    },
                    "y": {
                      "maximum": 4096,
                      "minimum": 0,
                      "type": "number"
                    }
                  },
                  "required": [
                    "x",
                    "y"
                  ],
                  "type": "object"
                },
                "maxItems": 64,
                "minItems": 2,
                "type": "array"
              },
              "radius": {
                "maximum": 2048,
                "minimum": 0,
                "type": "number"
              },
              "shape": {
                "enum": [
                  "circle",
                  "rect",
                  "arrow",
                  "label",
                  "line",
                  "polyline",
                  "arc",
                  "platter",
                  "ink"
                ],
                "type": "string"
              },
              "ink_tool": {
                "description": "Hand-drawn ink tool when shape is ink",
                "enum": [
                  "pen",
                  "pen2",
                  "pen3",
                  "pen4",
                  "pen5",
                  "pen6",
                  "pen7",
                  "eraser",
                  "selection",
                  "bg",
                  "text1"
                ],
                "type": "string"
              },
              "stroke_width": {
                "description": "Stroke width in pixels for vector or ink shapes (1 to 48)",
                "maximum": 48,
                "minimum": 1,
                "type": "number"
              },
              "stroke_speed": {
                "description": "Progressive draw-in speed multiplier for ink strokes (0.25 to 4)",
                "maximum": 4,
                "minimum": 0.25,
                "type": "number"
              },
              "typography": {
                "description": "Semantic typography scale for platter and text1 annotations",
                "enum": [
                  "largeTitle",
                  "title",
                  "title2",
                  "title3",
                  "headline",
                  "subheadline",
                  "body",
                  "callout",
                  "footnote",
                  "caption",
                  "caption2"
                ],
                "type": "string"
              },
              "padding_px": {
                "description": "Inner padding in pixels for platter annotations (4 to 32)",
                "maximum": 32,
                "minimum": 4,
                "type": "integer"
              },
              "draggable": {
                "description": "Allow the user to reposition a platter annotation",
                "type": "boolean"
              },
              "preserve_on_interrupt": {
                "description": "Keep this annotation visible when a turn is interrupted",
                "type": "boolean"
              },
              "canvas_id": {
                "description": "Optional floating canvas window identifier (up to 32 concurrent canvases)",
                "maxLength": 64,
                "type": "string"
              },
              "start_angle": {
                "maximum": 720,
                "minimum": -360,
                "type": "number"
              },
              "step": {
                "maximum": 99,
                "minimum": 1,
                "type": "integer"
              },
              "tint": {
                "description": "Optional frosted backdrop tint for platter annotations (semantic color or hex)",
                "type": "string"
              },
              "to_x": {
                "maximum": 4096,
                "minimum": 0,
                "type": "number"
              },
              "to_y": {
                "maximum": 4096,
                "minimum": 0,
                "type": "number"
              },
              "width": {
                "maximum": 4096,
                "minimum": 1,
                "type": "number"
              },
              "x": {
                "maximum": 4096,
                "minimum": 0,
                "type": "number"
              },
              "y": {
                "maximum": 4096,
                "minimum": 0,
                "type": "number"
              }
            },
            "required": [
              "shape",
              "x",
              "y"
            ],
            "type": "object"
          },
          "maxItems": 12,
          "minItems": 1,
          "type": "array"
        },
        "app": {
          "description": "Target app selector matching the latest get_app_state when source is app.",
          "type": "string"
        },
        "group_id": {
          "description": "Optional group identifier shared by this batch so the user or model can dismiss the group together.",
          "maxLength": 64,
          "type": "string"
        },
        "mode": {
          "default": "replace",
          "description": "replace clears prior annotations for this session first; append keeps them up to the max limit.",
          "enum": [
            "replace",
            "append"
          ],
          "type": "string"
        },
        "persist": {
          "default": false,
          "description": "Retain these annotations per display until explicitly cleared or dismissed by the user instead of auto-expiring.",
          "type": "boolean"
        },
        "source": {
          "description": "Which latest capture in this turn the coordinates refer to. Defaults to app on macOS and the latest capture on Windows.",
          "enum": [
            "app",
            "desktop"
          ],
          "type": "string"
        },
        "ttl_ms": {
          "default": 8000,
          "description": "Auto-clear delay in milliseconds (1000 to 30000), or 0 for persistent per-display retention.",
          "maximum": 30000,
          "minimum": 0,
          "type": "integer"
        }
      },
      "required": [
        "annotations"
      ],
      "type": "object"
    },
    "name": "show_screen_guide"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": false,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Execute a short bounded sequence (1 to 16 steps) of deterministic UI actions in one tool call against the latest observation, then optionally capture one post-action observation. Stops early on focus/window change, submit/dialog key boundaries followed by further steps, Escape, physical user takeover, or cancellation, returning the redacted prefix of executed steps and stop reason.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "app": {
          "description": "Target application selector (required when mode is ax; omitted when mode is desktop)",
          "type": "string"
        },
        "image_detail": {
          "description": "Optional resolution preset for the post-batch observation when observe_after is true: standard (1280px), fast (1024px), or original (2560px)",
          "enum": [
            "standard",
            "fast",
            "original"
          ],
          "type": "string"
        },
        "mode": {
          "description": "Execution surface: ax for app-scoped actions (macOS/Windows) or desktop for full-desktop actions (macOS/Windows)",
          "enum": [
            "ax",
            "desktop"
          ],
          "type": "string"
        },
        "include_cursor": {
          "default": true,
          "description": "Composite the live mouse cursor into the post-batch desktop observation (default true)",
          "type": "boolean"
        },
        "observe_after": {
          "default": true,
          "description": "Capture one observation after the batch finishes or stops early (default true)",
          "type": "boolean"
        },
        "steps": {
          "description": "Ordered list of 1 to 16 allowlisted steps. ax allows click, drag, type_text, set_value, select_text, press_key, paste, scroll, window_frame, focus_app, wait, confirm. desktop allows desktop_click, desktop_move, desktop_drag, desktop_scroll, desktop_type_text, desktop_press_key, desktop_paste, window_frame, focus_app, wait, confirm.",
          "items": {
            "properties": {
              "action": {
                "enum": [
                  "click",
                  "drag",
                  "type_text",
                  "set_value",
                  "select_text",
                  "press_key",
                  "paste",
                  "scroll",
                  "desktop_click",
                  "desktop_move",
                  "desktop_drag",
                  "desktop_scroll",
                  "desktop_type_text",
                  "desktop_press_key",
                  "desktop_paste",
                  "window_frame",
                  "focus_app",
                  "wait",
                  "confirm"
                ],
                "type": "string"
              },
              "duration_ms": {
                "description": "Wait or pacing confirmation duration in milliseconds (1 to 15000)",
                "maximum": 15000,
                "minimum": 1,
                "type": "integer"
              },
              "auto_approve": {
                "description": "For confirm pacing steps, auto-approve when the countdown ring finishes unless the user cancels (default true)",
                "type": "boolean"
              },
              "confirm_reason": {
                "description": "Optional reason to require in-place confirmation before the batch runs only when a step performs an irreversible action not explicitly authorized by the user in the current turn (such as actual financial payments, unspecified bulk permanent deletion, or out-of-scope submissions). Leave empty when the user explicitly instructed clicking, sending, closing, or deleting the specific target in this turn.",
                "type": "string"
              },
              "app": {
                "description": "Target application name, bundle ID, or full path for focus_app or window_frame",
                "type": "string"
              },
              "width": {
                "description": "Target window width in logical screen points for window_frame",
                "type": "number"
              },
              "height": {
                "description": "Target window height in logical screen points for window_frame",
                "type": "number"
              },
              "focus": {
                "description": "Whether window_frame should also focus the target application",
                "type": "boolean"
              },
              "raise": {
                "description": "Whether window_frame should raise the window to front",
                "type": "boolean"
              }
            },
            "required": [
              "action"
            ],
            "type": "object"
          },
          "maxItems": 16,
          "minItems": 1,
          "type": "array"
        },
        "stop_on_focus_change": {
          "default": true,
          "description": "Stop immediately if foreground app or window focus changes mid-batch (default true)",
          "type": "boolean"
        }
      },
      "required": [
        "mode",
        "steps"
      ],
      "type": "object"
    },
    "name": "batch_actions"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "Clear one screen guide annotation by id, one group by group_id, or clear all annotations for the current session.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "all": {
          "default": true,
          "type": "boolean"
        },
        "group_id": {
          "maxLength": 64,
          "type": "string"
        },
        "id": {
          "maxLength": 64,
          "type": "string"
        }
      },
      "type": "object"
    },
    "name": "clear_screen_guide"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": false
    },
    "description": "Save or update a structured shared working note for the current Computer Use task (visible and editable by the user; subject to per-task note and word limits).",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "content": {
          "maxLength": 8000,
          "minLength": 1,
          "type": "string"
        },
        "title": {
          "maxLength": 120,
          "minLength": 1,
          "type": "string"
        }
      },
      "required": [
        "title",
        "content"
      ],
      "type": "object"
    },
    "name": "write_task_note"
  },
  {
    "annotations": {
      "destructiveHint": false,
      "idempotentHint": true,
      "openWorldHint": false,
      "readOnlyHint": true
    },
    "description": "Read all shared working notes recorded for the current Computer Use session.",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {},
      "type": "object"
    },
    "name": "read_task_notes"
  }
] as const;

/**
 * Compact six-tool schema set for Screen Companion sessions
 * to eliminate per-turn prompt bloat while preserving full desktop control, app/URL launch,
 * batched mixed-key execution, and on-screen annotations.
 */
export const COMPANION_CORE_TOOLS = [
  {
    name: 'get_desktop_screenshot',
    description: 'Desktop and cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        display_id: { type: 'number' },
        force_screenshot: { type: 'boolean' },
        image_detail: { type: 'string', enum: ['fast', 'standard', 'original'] },
        view_mode: { type: 'string', enum: ['active_display', 'all_displays'] },
        include_ax_tree: { type: 'boolean' },
      },
    },
  },
  {
    name: 'batch_actions',
    description: '1-16 steps: click/move/drag/scroll/type_text/press_key/paste/window_frame/focus_app/wait/confirm.',
    inputSchema: {
      type: 'object',
      required: ['steps'],
      properties: {
        mode: { type: 'string', enum: ['desktop', 'ax'] },
        app: { type: 'string' },
        observe_after: { type: 'boolean' },
        include_ax_tree: { type: 'boolean' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            required: ['action'],
            properties: {
              action: { type: 'string' },
              x: { type: 'number' },
              y: { type: 'number' },
              width: { type: 'number' },
              height: { type: 'number' },
              app: { type: 'string' },
              focus: { type: 'boolean' },
              raise: { type: 'boolean' },
              button: { type: 'string', enum: ['left', 'right', 'middle'] },
              click_count: { type: 'integer' },
              from_x: { type: 'number' },
              from_y: { type: 'number' },
              to_x: { type: 'number' },
              to_y: { type: 'number' },
              text: { type: 'string' },
              key: { type: 'string' },
              delta_x: { type: 'integer' },
              delta_y: { type: 'integer' },
              duration_ms: { type: 'integer' },
              ms: { type: 'integer' },
              confirm_reason: { type: 'string' },
              auto_approve: { type: 'boolean' },
              element_index: { type: 'string' },
            },
          },
        },
      },
    },
  },
  {
    name: 'open_app',
    description: 'Focus or launch.',
    inputSchema: {
      type: 'object',
      required: ['app'],
      properties: { app: { type: 'string' }, observe_after: { type: 'boolean' } },
    },
  },
  {
    name: 'open_url',
    description: 'HTTP(S) only.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string' } },
    },
  },
  {
    name: 'show_screen_guide',
    description: 'Highlight/arrow/platter.',
    inputSchema: {
      type: 'object',
      properties: {
        clear: { type: 'boolean' },
        annotations: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'inspect',
    description: 'Read desktop state without taking a screenshot.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'foreground', 'displays', 'ax', 'history'] },
        max_ax_nodes: { type: 'integer', minimum: 1, maximum: 100, default: 40 },
      },
    },
  },
] as const;
