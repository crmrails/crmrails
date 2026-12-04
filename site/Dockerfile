# Home page of crmrails: a static site served by nginx.
# Build from the repository root so llms.txt is served at /llms.txt:
#   docker build -f site/Dockerfile -t crmrails-site .
#   docker run --rm -p 8080:80 crmrails-site      # http://localhost:8080
FROM nginx:1.27-alpine
COPY site/nginx.conf /etc/nginx/conf.d/default.conf
COPY site/index.html site/robots.txt /usr/share/nginx/html/
COPY llms.txt /usr/share/nginx/html/llms.txt
EXPOSE 80
HEALTHCHECK CMD wget -qO- http://127.0.0.1/healthz || exit 1
