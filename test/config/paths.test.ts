import { describe, expect, it } from "vitest";

import { resolveAtevaHome, resolveAtevaPaths } from "../../src/config/paths.js";

describe("ATEVA Agent paths", () => {
  it("uses a fully branded Windows application directory", () => {
    const home = resolveAtevaHome({
      platform: "win32",
      userHome: "C:\\Users\\engineer",
      env: { LOCALAPPDATA: "C:\\Users\\engineer\\AppData\\Local" },
    });

    expect(home).toBe("C:\\Users\\engineer\\AppData\\Local\\ATEVA Agent");
    expect(home.toLowerCase()).not.toContain(".pi");
  });

  it("honors ATEVA_AGENT_HOME and keeps every runtime path below it", () => {
    const home = resolveAtevaHome({
      platform: "win32",
      userHome: "C:\\Users\\engineer",
      env: { ATEVA_AGENT_HOME: "D:\\ateva-home" },
    });
    const paths = resolveAtevaPaths(home);

    expect(paths.home).toBe("D:\\ateva-home");
    expect(Object.values(paths).every((path) => path.startsWith(paths.home))).toBe(true);
  });
});

