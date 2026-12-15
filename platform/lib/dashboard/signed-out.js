const config = await (await fetch('/web.json', { cache: 'no-store' })).json();
document.getElementById('public').href = config.baseUrl;
