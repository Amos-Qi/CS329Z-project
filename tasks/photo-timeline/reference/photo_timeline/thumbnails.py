import shutil


def copy_previews(root, output, photos):
    """Copy each referenced JPEG unchanged to its relative path under output."""
    for photo in photos:
        target = output / photo['path']
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / photo['path'], target)
