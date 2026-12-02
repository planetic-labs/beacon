import { chromium, expect } from "@playwright/test";
import { createServer } from "../apps/web/node_modules/vite/dist/node/index.js";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../apps/web/", import.meta.url));
const vite = await createServer({ root, configFile: root+"vite.config.ts", server:{host:"127.0.0.1",port:0} });
await vite.listen();
const base = `http://127.0.0.1:${(vite.httpServer!.address() as { port: number }).port}`;
const browser = await chromium.launch({executablePath:"/usr/bin/chromium",args:["--no-sandbox"]});
const personal = {id:"019a0000-0000-7000-8000-000000000001",name:"Личный Профиль",firstName:"Личный",lastName:"Профиль",role:"admin"};
const system = {...personal,id:"019a0000-0000-7000-8000-000000000002",name:"Мастер Beacon",firstName:"Мастер",lastName:"Beacon",role:"user"};
try {
  for (const width of [390, 1440]) {
    const mobile = width < 781;
    const context = await browser.newContext({ viewport:{width,height:800}, hasTouch:mobile, isMobile:mobile, serviceWorkers:"block" });
    let revoked = false;
    await context.route("**/socket.io/**", route => route.abort());
    await context.route("**/api/**", route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      const delegated = request.headers()["x-beacon-system-profile"] === system.id;
      if (delegated && revoked) return route.fulfill({ status:401,json:{error:"Доступ отозван"} });
      if (path === "/api/v1/me") return route.fulfill({json:delegated ? {...system,operatorId:personal.id} : personal});
      if (path === "/api/v1/system-profiles") return route.fulfill({json:revoked ? [] : [system]});
      if (path === "/api/push") return route.fulfill({json:{configured:false}});
      return route.fulfill({json:[]});
    });
    const first = await context.newPage(), second = await context.newPage();
    await Promise.all([first.goto(base),second.goto(base)]);
    await expect(second.getByRole("button",{name:"Открыть профиль"})).toBeVisible();
    if (mobile) await first.getByRole("button",{name:"Ещё",exact:true}).click();
    else await first.getByRole("button",{name:"Настройки",exact:true}).click();
    await first.getByRole("button",{name:'Перейти в профиль «Мастер Beacon»'}).click();
    const leave = first.getByRole("button",{name:"Вернуться в личный профиль"});
    await expect(leave).toBeVisible();
    await expect(second.getByText("Системный профиль · Мастер Beacon")).toHaveCount(0);
    await first.reload({waitUntil:"commit"});
    await expect(leave).toBeVisible();
    await leave.click();
    await expect(first.getByRole("button",{name:"Открыть профиль"})).toBeVisible();
    await expect(leave).toHaveCount(0);
    await first.goto(base+"/more");
    await first.getByRole("button",{name:'Перейти в профиль «Мастер Beacon»'}).click();
    await expect(leave).toBeVisible();
    revoked = true;
    await first.reload({waitUntil:"commit"});
    await expect(first.getByRole("button",{name:"Открыть профиль"})).toBeVisible();
    await expect(leave).toHaveCount(0);
    await context.close();
    console.log(`PASS system profile switching, tab isolation and revoked access at ${width}px`);
  }
} finally {
  await browser.close();
  await vite.close();
}
