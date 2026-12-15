import { definePluginApp, experimental_THREAD_ACTION_GROUPS, type PluginThreadActionTarget } from "@get-bb/plugin-sdk/app";
import { useShelfActions, useShelfMenu } from "./actions.js";
import { browserTimeZone } from "./time.js";
import { LATER_PRESETS, presetTime } from "./model.js";
import { ShelfList } from "./shelf-list.js";

/** Open and not running. Later would hide a live agent, and Done would stop it. */
function canFile(thread: PluginThreadActionTarget): boolean {
  return thread.archivedAt === null && !["active", "starting", "stopping"].includes(thread.status);
}

export default definePluginApp((app) => {
  app.slots.experimental_threadList({
    id: "shelf",
    title: "Shelf",
    description: "Needs you, Active, Working, Later, Backlog and Done shelves. Done threads archive when nothing would be lost.",
    component: ShelfList,
  });

  // The same Later and Done in bb's thread menu, wherever it opens.
  app.slots.experimental_threadAction({
    id: "later",
    title: "Later",
    icon: "Clock",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: useShelfActions,
    item: ({ thread, data }) => {
      if (!canFile(thread)) return null;
      const now = Date.now();
      const times = new Map(LATER_PRESETS.map((preset) => [preset.id as string, presetTime(preset.id, now, browserTimeZone())]));
      return {
        label: "Later",
        icon: "Clock",
        choices: {
          heading: "Bring it back",
          items: LATER_PRESETS.map((preset) => ({ id: preset.id, label: preset.label, disabled: times.get(preset.id) === null })),
        },
        run: async ({ value }) => {
          const until = value === undefined ? null : times.get(value);
          if (until != null) await data.later(thread.id, until);
        },
      };
    },
  });
  app.slots.experimental_threadAction({
    id: "backlog",
    title: "Backlog",
    icon: "ListTodo",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: useShelfActions,
    item: ({ thread, data }) =>
      canFile(thread) ? { label: "Backlog", icon: "ListTodo", run: () => data.backlog(thread.id) } : null,
  });
  // Phones show no row buttons, so the menu is their way back.
  app.slots.experimental_threadAction({
    id: "restore",
    title: "Back to Working",
    icon: "RotateCcw",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: useShelfMenu,
    item: ({ thread, data }) =>
      thread.archivedAt !== null || !data.filed.has(thread.id)
        ? null
        : { label: "Back to Working", icon: "RotateCcw", run: () => data.actions.restore(thread.id) },
  });
  app.slots.experimental_threadAction({
    id: "done",
    title: "Done",
    icon: "Check",
    group: experimental_THREAD_ACTION_GROUPS.organize,
    useData: useShelfActions,
    item: ({ thread, data }) =>
      canFile(thread) ? { label: "Done", icon: "Check", run: () => data.done(thread.id) } : null,
  });
});
