import type { FileChooser, Locator, Page } from "@playwright/test"

export async function chooseAttachment(page: Page, scope: Page | Locator, files: Parameters<FileChooser["setFiles"]>[0]) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    scope.getByRole("button", { name: "+ File", exact: true }).click(),
  ])
  await chooser.setFiles(files)
}
