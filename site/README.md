# crmrails home page

A static page (`index.html`) served by nginx, with `llms.txt` from the repository root at `/llms.txt`. Not part of the npm package.

```bash
docker build -f site/Dockerfile -t crmrails-site .   # from the repository root
docker run --rm -p 8080:80 crmrails-site               # http://localhost:8080
```

Design: the "crmrails home page" canvas in Claude Design. Facts on the page follow README.md and the measurements in it; update both together.
