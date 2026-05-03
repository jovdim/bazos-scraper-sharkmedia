const { chromium } = require("playwright");

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.goto("https://sluzby.bazos.sk/remesla/", {
    waitUntil: "domcontentloaded",
  });

  // Get the HTML of the listing area
  const html = await page.evaluate(() => {
    // Try to find listing containers
    const maincontent = document.querySelector(".maincontent");
    if (maincontent) return "MAINCONTENT:\n" + maincontent.innerHTML.substring(0, 5000);

    // Try inzeraty class
    const inzeraty = document.querySelectorAll(".inzeraty");
    if (inzeraty.length > 0) {
      return "INZERATY items: " + inzeraty.length + "\n" + inzeraty[0].outerHTML;
    }

    // Try nadpis class
    const nadpis = document.querySelectorAll(".nadpis");
    if (nadpis.length > 0) {
      return "NADPIS items: " + nadpis.length + "\n" + nadpis[0].parentElement.outerHTML.substring(0, 3000);
    }

    // Fallback: get body classes and first chunk
    const body = document.body;
    const allClasses = [...new Set([...document.querySelectorAll("[class]")].map(el => el.className))];
    return "ALL CLASSES:\n" + allClasses.join("\n") + "\n\nBODY snippet:\n" + body.innerHTML.substring(0, 5000);
  });

  console.log(html);

  // Also check an individual listing page
  const firstLink = await page.evaluate(() => {
    const links = document.querySelectorAll('a[href*="/inzerat/"]');
    return links.length > 0 ? links[0].href : null;
  });
  console.log("\n\nFIRST LISTING LINK:", firstLink);

  if (firstLink) {
    await page.goto(firstLink, { waitUntil: "domcontentloaded" });
    const detailHtml = await page.evaluate(() => {
      const allClasses = [...new Set([...document.querySelectorAll("[class]")].map(el => el.className))];
      return "DETAIL CLASSES:\n" + allClasses.join("\n") + "\n\nBODY snippet:\n" + document.body.innerHTML.substring(0, 8000);
    });
    console.log("\n\nDETAIL PAGE:\n", detailHtml);
  }

  await browser.close();
})();
