const config = await (await fetch('/web.json', { cache: 'no-store' })).json();
location.replace(config.baseUrl + '/');
