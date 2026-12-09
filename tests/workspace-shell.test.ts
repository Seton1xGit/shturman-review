import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkspaceShell } from "../src/components/workspace-shell";
import { workspaceSections } from "../src/components/workspace-navigation";

const render = (businessCount = 0, budgetCount = 0, directConnected = false, name = "Иван") =>
  renderToStaticMarkup(createElement(WorkspaceShell, { name, businessCount, budgetCount, directConnected },
    workspaceSections.filter(section => section.id !== "workspace-overview").map(section => createElement("section", { id: section.id, key: section.id }, section.label))));

describe("Оболочка кабинета", () => {
  it("каждый раздел открывает отдельную страницу вместо прокрутки", () => {
    const html = render();
    for (const address of ["/dashboard", "/dashboard/preparation", "/dashboard/advertising", "/dashboard/results", "/dashboard/customers", "/dashboard/connections", "/dashboard/history"]) {
      expect(html).toContain(`href="${address}"`);
    }
    expect(html).not.toContain('href="#campaign-results"');
    expect(html).not.toContain('href="#business-setup"');
  });
  it("показывает незаполненные настройки без вымышленных расходов и клиентов", () => {
    const html = render();
    expect(html).toContain("Не заполнено"); expect(html).toContain("Не подключён"); expect(html).toContain("Не задан");
    expect(html).not.toContain("₽"); expect(html).not.toContain("Клиентов получено"); expect(html).not.toContain("Готово к запуску");
  });
  it("страница раздела не добавляет обзор и отмечает только свой пункт меню", () => {
    const html = renderToStaticMarkup(createElement(WorkspaceShell, { name: "Иван", businessCount: 1, budgetCount: 1, directConnected: true, activeSection: "campaign-results" },
      createElement("section", { id: "campaign-results" }, "Результаты")));
    expect(html).toMatch(/<a\b(?=[^>]*\bhref="\/dashboard\/results")(?=[^>]*\baria-current="page")[^>]*>/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).not.toContain('id="workspace-overview"');
    expect(html).not.toContain('aria-label="Сохранённые настройки"');
    expect(html).toContain('id="campaign-results"');
    expect(html).toContain('href="#workspace-content"');
  });
  it("различает сохранённые настройки и действительное подключение", () => {
    const html = render(1, 2, true);
    expect(html).toContain("Описание сохранено"); expect(html).toContain("Подключён"); expect(html).toContain("Период сохранён");
    expect(render(1, 2, false)).toContain("Не подключён");
    expect(html).not.toContain("Реклама запущена");
  });
  it("все пункты меню ведут к разделам, а имя пользователя безопасно отображается", () => {
    const html = render(0, 0, false, "<script>alert(1)</script>");
    for (const section of workspaceSections) {
      expect(html).toContain(`href="${section.href}"`); expect(html).toContain(`id="${section.id}"`);
    }
    expect(html).toContain('href="#workspace-content"');
    expect(html).toContain("&lt;script&gt;"); expect(html).not.toContain("<script>alert(1)</script>");
  });
});
