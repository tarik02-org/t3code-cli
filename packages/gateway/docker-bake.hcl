variable "IMAGE" {
  default = "t3code-gateway"
}

variable "VERSION" {
  default = "0.0.0-dev"
}

# More tags for the same image, comma-separated, such as the moving `nightly`.
variable "EXTRA_TAGS" {
  default = ""
}

target "image" {
  context = "."
  dockerfile = "Containerfile"
  platforms = ["linux/amd64", "linux/arm64"]
  tags = concat(
    ["${IMAGE}:${VERSION}"],
    [for tag in split(",", EXTRA_TAGS) : "${IMAGE}:${tag}" if tag != ""],
  )
  cache-from = ["type=gha,scope=image"]
  cache-to = ["type=gha,scope=image,mode=max"]
}

group "default" {
  targets = ["image"]
}
